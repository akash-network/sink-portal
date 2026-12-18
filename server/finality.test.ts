import { testTransfer } from "./test/fixtures";
import { anchorId } from "./chain/records";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BN, Program, web3, type IdlAccounts } from "@coral-xyz/anchor";
import {
  ACCOUNT_SIZE,
  AccountLayout,
  AccountState,
  MintLayout,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import idl from "./chain/idls/akt.json";
import type { Akt } from "./chain/idls/akt";
import {
  SolanaObserver,
  SolanaUnavailableError,
  decodeRecord,
} from "./chain/solana";

async function fixture(t: TestContext) {
  const rpc = new web3.Connection("http://127.0.0.1:8899");
  const program = new Program<Akt>(idl, { connection: rpc });
  const pda = (seed: string) =>
    web3.PublicKey.findProgramAddressSync(
      [Buffer.from(seed)],
      program.programId,
    )[0];
  const config = {
    genesisHash: web3.Keypair.generate().publicKey.toBase58(),
    programId: program.programId,
    mint: pda("mint"),
    lightClientProgram: web3.Keypair.generate().publicKey,
    akashChainId: "akash-test",
    maxAgeSeconds: 60,
  };
  const record = decodeRecord(testTransfer());
  const status: IdlAccounts<Akt>["transferStatus"] = {
    id: anchorId(record.id),
    proofHeight: new BN(3),
    resolvedAtSlot: new BN(100),
    outcome: { minted: { amount: new BN(60), recipient: record.recipient } },
  };
  const info = (
    data: Buffer,
    owner = program.programId,
  ): web3.AccountInfo<Buffer> => ({
    data,
    owner,
    executable: false,
    lamports: 1,
    rentEpoch: 0,
  });
  const mint = Buffer.alloc(MintLayout.span);
  MintLayout.encode(
    {
      mintAuthorityOption: 1,
      mintAuthority: pda("mint_authority"),
      supply: 60n,
      decimals: 6,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: web3.PublicKey.default,
    },
    mint,
  );
  const accounts: (web3.AccountInfo<Buffer> | null)[] = [
    { ...info(Buffer.alloc(0)), executable: true },
    info(
      await program.coder.accounts.encode("launchConfig", {
        version: 2,
        initializer: record.recipient,
        mint: config.mint,
        bridgeEnabled: true,
        initializedAtSlot: new BN(1),
        bump: 1,
        mintAuthorityBump: 1,
      }),
    ),
    info(
      await program.coder.accounts.encode("bridgeConfig", {
        lightClientProgram: config.lightClientProgram,
        chainId: config.akashChainId,
        policy: {
          perTransferMax: new BN(100),
          dailyMintCap: new BN(1000),
          vaults: [],
        },
        mintDay: new BN(1),
        mintedToday: new BN(60),
      }),
    ),
    info(mint, TOKEN_PROGRAM_ID),
    info(await program.coder.accounts.encode("transferStatus", status)),
  ];
  t.mock.method(rpc, "getGenesisHash", async () => config.genesisHash);
  t.mock.method(rpc, "getMultipleAccountsInfoAndContext", async () => ({
    context: { slot: 110 },
    value: accounts,
  }));
  t.mock.method(rpc, "getBlockTime", async () => Math.floor(Date.now() / 1000));
  const blocks = t.mock.method(rpc, "getBlock", async () => null);
  return {
    rpc,
    record,
    accounts,
    blocks,
    program,
    config,
    info,
    observer: new SolanaObserver(rpc, config),
  };
}

test("SPL mint supply preserves the full little-endian u64", () => {
  const mint = Buffer.alloc(MintLayout.span);
  const offset = MintLayout.offsetOf("supply");
  assert.ok(offset !== undefined);
  const supply = 0xfedcba9876543210n;
  mint.writeBigUInt64LE(supply, offset);
  const decoded = MintLayout.decode(mint);
  assert.equal(decoded.supply, supply);
  const encoded = Buffer.alloc(MintLayout.span);
  MintLayout.encode(decoded, encoded);
  assert.deepEqual(encoded, mint);
});

test("Solana RPC returns a finalized slot and propagates RPC errors", async () => {
  const rpc = new web3.Connection("http://127.0.0.1:8899", {
    fetch: async (_, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.jsonrpc, "2.0");
      assert.equal(typeof request.id, "string");
      const reply = { jsonrpc: "2.0", id: request.id };
      if (request.method === "getSlot") {
        assert.deepEqual(request.params, [{ commitment: "finalized" }]);
        return Response.json({ ...reply, result: 123 });
      }
      assert.equal(request.method, "getGenesisHash");
      return Response.json({
        ...reply,
        error: { code: -32000, message: "Genesis unavailable" },
      });
    },
  });
  assert.equal(await rpc.getSlot("finalized"), 123);
  await assert.rejects(rpc.getGenesisHash(), /Genesis unavailable/);
});

test("portal reads finalized mint without requiring pruned block evidence", async (t) => {
  const f = await fixture(t);
  const result = await f.observer.observeFinalized(f.record);
  assert.equal(result.kind, "resolved");
  if (result.kind === "resolved") {
    assert.equal(result.slot, 100n);
    assert.equal(result.proofHeight, 3n);
  }
  assert.equal(f.blocks.mock.callCount(), 0);
  assert.deepEqual(await f.observer.deployment(), {
    contextSlot: 110n,
    bridgeEnabled: true,
    perTransferMax: 100n,
  });
});

test("unavailable Solana transport is distinct from invalid state and absence", async (t) => {
  const unavailable = await fixture(t);
  t.mock.method(unavailable.rpc, "getGenesisHash", async () => {
    throw new Error("connection refused");
  });
  await assert.rejects(
    unavailable.observer.observeFinalized(unavailable.record),
    SolanaUnavailableError,
  );
  const invalid = await fixture(t);
  assert.ok(invalid.accounts[4]);
  invalid.accounts[4].owner = web3.SystemProgram.programId;
  await assert.rejects(
    invalid.observer.observeFinalized(invalid.record),
    (error: unknown) =>
      error instanceof Error && !(error instanceof SolanaUnavailableError),
  );
  const absent = await fixture(t);
  absent.accounts[4] = null;
  assert.deepEqual(await absent.observer.observeFinalized(absent.record), {
    kind: "absent",
    contextSlot: 110n,
  });
});

test("mint quota resets only when finalized Solana time enters a new UTC day", async (t) => {
  const f = await fixture(t);
  const now = 86410_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(f.rpc, "getBlockTime", async () => 86410);
  assert.deepEqual(await f.observer.mintQuota(), {
    capUakt: "1000",
    usedUakt: "60",
    maxTransferUakt: "100",
    resetAt: "1970-01-03T00:00:00.000Z",
  });
  t.mock.method(Date, "now", () => 172810_000);
  t.mock.method(f.rpc, "getBlockTime", async () => 172810);
  assert.deepEqual(await f.observer.mintQuota(), {
    capUakt: "1000",
    usedUakt: "0",
    maxTransferUakt: "100",
    resetAt: "1970-01-04T00:00:00.000Z",
  });
  t.mock.method(f.rpc, "getBlockTime", async () => null);
  await assert.rejects(f.observer.mintQuota());
});

test("void reasons survive finalized observation", async (t) => {
  for (const [reason, expected] of [
    [{ invalidRecipient: {} }, "invalid_recipient"],
    [{ governance: {} }, "governance"],
  ] as const) {
    const f = await fixture(t);
    f.accounts[4] = f.info(
      await f.program.coder.accounts.encode("transferStatus", {
        id: anchorId(f.record.id),
        proofHeight: new BN(3),
        resolvedAtSlot: new BN(100),
        outcome: { voided: { reason } },
      }),
    );
    const result = await f.observer.observeFinalized(f.record);
    assert.equal(result.kind === "resolved" && result.voidReason, expected);
  }
});

test("recipient check mirrors the mint program's recipient rule", async (t) => {
  const f = await fixture(t);
  const vault = web3.PublicKey.findProgramAddressSync(
    [Buffer.from("vault")],
    web3.Keypair.generate().publicKey,
  )[0];
  f.accounts[2] = f.info(
    await f.program.coder.accounts.encode("bridgeConfig", {
      lightClientProgram: f.config.lightClientProgram,
      chainId: f.config.akashChainId,
      policy: {
        perTransferMax: new BN(100),
        dailyMintCap: new BN(1000),
        vaults: [vault],
      },
      mintDay: new BN(1),
      mintedToday: new BN(60),
    }),
  );
  // Answers each extra key the observer asks for; the deployment accounts come first.
  const state = new Map<string, web3.AccountInfo<Buffer> | null>();
  t.mock.method(
    f.rpc,
    "getMultipleAccountsInfoAndContext",
    async (keys: web3.PublicKey[]) => ({
      context: { slot: 110 },
      value: [
        ...f.accounts.slice(0, 4),
        ...keys.slice(4).map((key) => state.get(key.toBase58()) ?? null),
      ],
    }),
  );
  const tokenAccount = (
    mint: web3.PublicKey,
    owner: web3.PublicKey,
    tokenState = AccountState.Initialized,
  ) => {
    const data = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode(
      {
        mint,
        owner,
        amount: 0n,
        delegateOption: 0,
        delegate: web3.PublicKey.default,
        state: tokenState,
        isNativeOption: 0,
        isNative: 0n,
        delegatedAmount: 0n,
        closeAuthorityOption: 0,
        closeAuthority: web3.PublicKey.default,
      },
      data,
    );
    return f.info(data, TOKEN_PROGRAM_ID);
  };
  const check = async (
    recipient: web3.PublicKey,
    account: web3.AccountInfo<Buffer> | null,
    ata: web3.AccountInfo<Buffer> | null = null,
  ) => {
    state.clear();
    state.set(recipient.toBase58(), account);
    state.set(
      getAssociatedTokenAddressSync(f.config.mint, recipient, true).toBase58(),
      ata,
    );
    return f.observer.recipient(recipient);
  };
  const wallet = web3.Keypair.generate().publicKey;
  const funded = f.info(Buffer.alloc(0), web3.SystemProgram.programId);
  const mintAuthority = web3.PublicKey.findProgramAddressSync(
    [Buffer.from("mint_authority")],
    f.config.programId,
  )[0];

  // Accepted: a new or funded wallet with no AKT account, an existing AKT
  // account of the wallet, a prefunded empty ATA address, and a policy vault.
  assert.equal(await check(wallet, null), null);
  assert.equal(await check(wallet, funded), null);
  assert.equal(
    await check(wallet, funded, tokenAccount(f.config.mint, wallet)),
    null,
  );
  assert.equal(await check(wallet, funded, funded), null);
  assert.equal(await check(vault, f.info(Buffer.alloc(8))), null);

  // Not a wallet: token accounts at keypair addresses, executable programs, other
  // program-owned accounts, off-curve keys outside the vault list, the zero key and
  // the mint authority.
  for (const [recipient, account] of [
    [wallet, f.info(Buffer.alloc(ACCOUNT_SIZE), TOKEN_PROGRAM_ID)],
    [wallet, f.info(Buffer.alloc(ACCOUNT_SIZE), TOKEN_2022_PROGRAM_ID)],
    [wallet, { ...funded, executable: true }],
    [wallet, f.info(Buffer.alloc(200), web3.StakeProgram.programId)],
    [mintAuthority, null],
    [web3.PublicKey.default, null],
    [f.config.programId, { ...funded, executable: true }],
  ] as const)
    assert.equal(
      await check(recipient, account),
      "not_a_wallet",
      recipient.toBase58(),
    );
  const offCurve = web3.PublicKey.findProgramAddressSync(
    [Buffer.from("other")],
    web3.Keypair.generate().publicKey,
  )[0];
  assert.equal(await check(offCurve, null), "not_a_wallet");

  // A wallet whose AKT account is frozen, owned by someone else, for another mint,
  // under another token program, or holding data while System-owned voids.
  for (const ata of [
    tokenAccount(f.config.mint, wallet, AccountState.Frozen),
    tokenAccount(f.config.mint, web3.Keypair.generate().publicKey),
    tokenAccount(web3.Keypair.generate().publicKey, wallet),
    { ...tokenAccount(f.config.mint, wallet), owner: TOKEN_2022_PROGRAM_ID },
    f.info(Buffer.alloc(1), web3.SystemProgram.programId),
  ])
    assert.equal(await check(wallet, funded, ata), "token_account_unusable");
});
