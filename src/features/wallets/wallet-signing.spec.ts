import { afterEach, expect, it, vi } from "vitest";
import { mock, mockDeep } from "vitest-mock-extended";
import { Secp256k1Wallet, serializeSignDoc } from "@cosmjs/amino";
import {
  DirectSecp256k1Wallet,
  makeSignBytes,
  makeSignDoc,
} from "@cosmjs/proto-signing";
import { fromBase64, fromBech32, toBase64, toHex } from "@cosmjs/encoding";
import { SigningStargateClient } from "@cosmjs/stargate";
import { KeplrClient } from "@cosmos-kit/keplr-extension";
import { KeplrClient as MobileClient } from "@cosmos-kit/keplr-mobile/cjs/wallet-connect/client";
import { keplrMobileInfo } from "@cosmos-kit/keplr-mobile";
import { WCClient } from "@cosmos-kit/walletconnect";
import type { Keplr } from "@keplr-wallet/provider-extension";
import { secp256k1 } from "@noble/curves/secp256k1";
import { AuthInfo, TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { MsgSink } from "@akashnetwork/chain-sdk/private-types/akash.v1";
import { akashSigner } from "./wallet-session";
import {
  signDeposit,
  submitIntent,
  validateSigned,
  type Intent,
} from "../transfers/bridge";
import {
  sinkRegistry,
  sinkAminoTypes,
  SINK_MSG_TYPE,
} from "../../../shared/sink";
import { walletNetwork } from "../../../e2e/fixture/wallet-network";

afterEach(() => vi.unstubAllGlobals());
const cases = [
  { transport: "native", ledger: false },
  { transport: "native", ledger: true },
  { transport: "mobile", ledger: false },
  { transport: "mobile", ledger: true },
];
const signingOptions = { preferNoSetFee: true, preferNoSetMemo: true };

async function setup({
  transport,
  ledger,
  reject = false,
}: {
  transport: string;
  ledger: boolean;
  reject?: boolean;
}) {
  const privateKey = new Uint8Array(32).fill(1); // public, unfunded test fixture
  const direct = await DirectSecp256k1Wallet.fromKey(privateKey, "akash");
  const amino = await Secp256k1Wallet.fromKey(privateKey, "akash");
  const [account] = await direct.getAccounts();
  const config = walletNetwork();
  const chainId = config.network.chainId;
  const key = {
    name: "Unfunded test fixture",
    algo: "secp256k1",
    pubKey: account.pubkey,
    address: fromBech32(account.address, 90).data,
    bech32Address: account.address,
    isNanoLedger: ledger,
    isKeystone: false,
    ethereumHexAddress: "0x0000000000000000000000000000000000000000",
  };
  const encodedKey = {
    ...key,
    pubKey: toBase64(key.pubKey),
    address: toBase64(key.address),
  };
  const signatures = vi.fn(() => {
    if (reject) throw new Error("Request rejected");
  });
  let client;
  if (transport === "native") {
    const provider = mock<Keplr>({
      getKey: async () => key,
      signDirect: async (_chain, address, doc, options) => {
        expect(options).toEqual(signingOptions);
        signatures();
        const { bodyBytes, authInfoBytes, chainId, accountNumber } = doc;
        if (!bodyBytes || !authInfoBytes || !chainId || !accountNumber)
          throw new Error("Incomplete direct sign document");
        const response = await direct.signDirect(address, {
          bodyBytes,
          authInfoBytes,
          chainId,
          accountNumber: BigInt(accountNumber.toString()),
        });
        return {
          ...response,
          signed: { ...response.signed, accountNumber },
        };
      },
      signAmino: async (_chain, address, doc, options) => {
        expect(options).toEqual(signingOptions);
        signatures();
        return amino.signAmino(address, doc);
      },
    });
    client = new KeplrClient(provider);
  } else {
    const signClient =
      mockDeep<Parameters<MobileClient["initKeplrWCClient"]>[0]>();
    signClient.session.getAll.mockReturnValue([
      mock<ReturnType<typeof signClient.session.getAll>[number]>({
        topic: "test-session",
        sessionProperties: {
          ...encodedKey,
          isNanoLedger: String(!ledger),
          isKeystone: "false",
          chainId,
        },
        namespaces: {
          cosmos: {
            accounts: [`cosmos:${chainId}:${account.address}`],
            methods:
              keplrMobileInfo.walletconnect?.requiredNamespaces?.methods ?? [],
            events: [],
          },
        },
      }),
    ]);
    signClient.request.mockImplementation(async ({ request }) => {
      if (request.method === "keplr_getKey") return encodedKey;
      expect(request.params.signOptions).toEqual(signingOptions);
      signatures();
      const { signer, signDoc } = request.params;
      if (request.method === "keplr_signAmino")
        return amino.signAmino(signer, signDoc);
      if (request.method !== "keplr_signDirect")
        throw new Error(`Unexpected method: ${request.method}`);
      const response = await direct.signDirect(signer, {
        ...signDoc,
        accountNumber: BigInt(signDoc.accountNumber),
        bodyBytes: fromBase64(signDoc.bodyBytes),
        authInfoBytes: fromBase64(signDoc.authInfoBytes),
      });
      return {
        ...response,
        signed: {
          ...response.signed,
          accountNumber: response.signed.accountNumber.toString(),
          bodyBytes: toBase64(response.signed.bodyBytes),
          authInfoBytes: toBase64(response.signed.authInfoBytes),
        },
      };
    });
    const mobile = new MobileClient(keplrMobileInfo);
    mobile.signClient = signClient;
    mobile.initKeplrWCClient(signClient, {});
    localStorage.removeItem("wallet-connect-v2-mobile-link");
    const candidate: unknown = mobile;
    if (!(candidate instanceof WCClient)) throw new Error("Expected WCClient");
    client = candidate;
  }
  client.setDefaultSignOptions(signingOptions);
  const signer = await akashSigner({
    client,
    chainId,
    isWalletConnected: true,
  });
  const signing = await SigningStargateClient.offline(signer, {
    registry: sinkRegistry(),
    aminoTypes: sinkAminoTypes(),
  });
  vi.spyOn(signing, "getChainId").mockResolvedValue(chainId);
  vi.spyOn(signing, "getSequence").mockResolvedValue({
    accountNumber: 7n,
    sequence: 11,
  });
  const intent: Intent = {
    config,
    sender: account.address,
    recipient: config.network.program,
    amountUakt: "1000001",
    generation: 1,
    expiresAt: Date.now() + 300_000,
    nonce: "probe",
    origin: "https://probe.invalid",
  };
  vi.stubGlobal("PORTAL_BUILD_ID", "a".repeat(64));
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ id: "a".repeat(64) }))),
  );
  return { signer, signing, intent, account, signatures };
}

it.each(cases)(
  "$transport Ledger=$ledger signs a valid transfer, saves it, and broadcasts once",
  async (options) => {
    const { signer, signing, intent, account, signatures } =
      await setup(options);
    let count = 0;
    const save = vi.fn();
    const outcome = await submitIntent(intent, {
      generation: () => 1,
      now: Date.now,
      stage: () => {},
      saved: () => {},
      save,
      sign: async () => {
        const raw = await signDeposit(signing, signer, intent);
        expect(validateSigned(raw, intent).length).toBeGreaterThan(0);
        const mode = AuthInfo.decode(raw.authInfoBytes).signerInfos[0].modeInfo
          ?.single?.mode;
        expect(mode).toBe(
          options.ledger
            ? SignMode.SIGN_MODE_LEGACY_AMINO_JSON
            : SignMode.SIGN_MODE_DIRECT,
        );
        const message = TxBody.decode(raw.bodyBytes).messages[0];
        const bytes = options.ledger
          ? serializeSignDoc({
              chain_id: intent.config.network.chainId,
              account_number: "7",
              sequence: "11",
              memo: "",
              fee: {
                amount: [
                  { denom: "uakt", amount: intent.config.fee.amountUakt },
                ],
                gas: intent.config.fee.gas,
              },
              msgs: [
                sinkAminoTypes().toAmino({
                  typeUrl: SINK_MSG_TYPE,
                  value: MsgSink.decode(message.value),
                }),
              ],
            })
          : makeSignBytes(
              makeSignDoc(
                raw.bodyBytes,
                raw.authInfoBytes,
                intent.config.network.chainId,
                7n,
              ),
            );
        const hash = new Uint8Array(
          await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
        );
        expect(secp256k1.verify(raw.signatures[0], hash, account.pubkey)).toBe(
          true,
        );
        return raw;
      },
      broadcast: async (bytes) => {
        expect(save).toHaveBeenCalledTimes(1);
        count++;
        return toHex(
          new Uint8Array(
            await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
          ),
        ).toUpperCase();
      },
    });
    expect(outcome.kind).toBe("accepted");
    expect(signatures).toHaveBeenCalledTimes(1);
    expect(count).toBe(1);
  },
);

it.each(cases)(
  "$transport Ledger=$ledger cancellation never saves, broadcasts or retries",
  async (options) => {
    const { signer, signing, intent, signatures } = await setup({
      ...options,
      reject: true,
    });
    const save = vi.fn();
    const broadcast = vi.fn();
    await expect(
      submitIntent(intent, {
        generation: () => 1,
        now: Date.now,
        stage: () => {},
        saved: () => {},
        save,
        broadcast,
        sign: () => signDeposit(signing, signer, intent),
      }),
    ).rejects.toThrow("Request rejected");
    expect(signatures).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  },
);
