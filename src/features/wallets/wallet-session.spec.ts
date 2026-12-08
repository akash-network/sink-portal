import { expect, it, vi } from "vitest";
import { mock, mockDeep } from "vitest-mock-extended";
import { KeplrClient } from "@cosmos-kit/keplr-extension";
import { keplrMobileInfo } from "@cosmos-kit/keplr-mobile";
import { KeplrClient as KeplrMobileClient } from "@cosmos-kit/keplr-mobile/cjs/wallet-connect/client";
import { WCClient } from "@cosmos-kit/walletconnect";
import type { Keplr } from "@keplr-wallet/provider-extension";
import {
  isOfflineDirectSigner,
  type OfflineDirectSigner,
} from "@cosmjs/proto-signing";
import { fromHex, toBase64 } from "@cosmjs/encoding";
import type { WalletClient } from "@cosmos-kit/core";
import { SigningStargateClient } from "@cosmjs/stargate";
import { AuthInfo, TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import {
  sinkAminoTypes,
  sinkMessage,
  sinkRegistry,
} from "../../../shared/sink";
import { akashSigner } from "./wallet-session";

it.each([false, true])(
  "keeps native Keplr signing compatible with Ledger=%s",
  async (isNanoLedger) => {
    const provider = mock<Keplr>({
      getKey: async () => ({
        name: "Test account",
        algo: "secp256k1",
        pubKey: new Uint8Array(33),
        address: new Uint8Array(20),
        bech32Address: "akash1qyqszqgpqyqszqgpqyqszqgpqyqszqgp7hm4m8",
        isNanoLedger,
        isKeystone: false,
        ethereumHexAddress: "0x0000000000000000000000000000000000000000",
      }),
    });
    const signer = await akashSigner({
      client: new KeplrClient(provider),
      chainId: "akashnet-2",
      isWalletConnected: true,
    });
    expect(isOfflineDirectSigner(signer)).toBe(!isNanoLedger);
    expect("signAmino" in signer).toBe(isNanoLedger);
  },
);

function mobileSession(
  cachedLedger: string | boolean | undefined,
  format: "flat" | "keys" = "flat",
) {
  const chainId = "akashnet-2";
  const key = {
    name: "Test account",
    algo: "secp256k1",
    pubKey: toBase64(
      fromHex(
        "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
      ),
    ),
    address: toBase64(new Uint8Array(20)),
    bech32Address: "akash1qyqszqgpqyqszqgpqyqszqgpqyqszqgp7hm4m8",
    ethereumHexAddress: "0x0000000000000000000000000000000000000000",
  };
  const signClient =
    mockDeep<Parameters<KeplrMobileClient["initKeplrWCClient"]>[0]>();
  const session = mock<ReturnType<typeof signClient.session.getAll>[number]>({
    topic: "test-keplr-session",
    namespaces: {
      cosmos: {
        accounts: [`cosmos:${chainId}:${key.bech32Address}`],
        methods: [
          "cosmos_getAccounts",
          "cosmos_signAmino",
          "cosmos_signDirect",
          ...(keplrMobileInfo.walletconnect?.requiredNamespaces?.methods ?? []),
        ],
        events: ["accountsChanged", "chainChanged", "keplr_accountsChanged"],
      },
    },
    sessionProperties:
      format === "keys"
        ? {
            keys: JSON.stringify([
              { ...key, chainId, isNanoLedger: cachedLedger },
            ]),
          }
        : {
            ...key,
            chainId,
            ...(typeof cachedLedger === "string"
              ? { isNanoLedger: cachedLedger }
              : {}),
          },
  });
  signClient.session.getAll.mockReturnValue([session]);
  const mobile = new KeplrMobileClient(keplrMobileInfo);
  mobile.signClient = signClient;
  mobile.initKeplrWCClient(signClient, {});
  mobile.setDefaultSignOptions({ preferNoSetMemo: true, preferNoSetFee: true });
  const client: unknown = mobile;
  if (!(client instanceof WCClient)) throw new Error("Expected WCClient");
  return {
    wallet: { client, chainId, isWalletConnected: true },
    key,
    signClient,
    session,
  };
}

it.each([
  { cached: "false", current: true },
  { cached: undefined, current: true },
  { cached: "true", current: false },
  { cached: undefined, current: false },
])(
  "uses the current mobile account when cached Ledger=$cached and current Ledger=$current",
  async ({ cached, current }) => {
    const { wallet, key, signClient, session } = mobileSession(cached);
    signClient.request.mockResolvedValue({ ...key, isNanoLedger: current });
    const signer = await akashSigner(wallet);
    expect(isOfflineDirectSigner(signer)).toBe(!current);
    expect(signClient.request).toHaveBeenCalledExactlyOnceWith({
      topic: session.topic,
      chainId: `cosmos:${wallet.chainId}`,
      request: {
        method: "keplr_getKey",
        params: { chainId: wallet.chainId },
      },
    });
  },
);

it("keeps a direct-only wallet on direct signing", async () => {
  const direct = mock<OfflineDirectSigner>();
  const client = mock<WalletClient>({
    getOfflineSigner: (_chainId, mode) => {
      if (mode !== "direct") throw new Error("Amino signing is unsupported");
      return direct;
    },
  });
  const signer = await akashSigner({
    client,
    chainId: "akashnet-2",
    isWalletConnected: true,
  });
  expect(isOfflineDirectSigner(signer)).toBe(true);
  if (!isOfflineDirectSigner(signer)) throw new Error("Expected direct signer");
  const signDoc = {
    chainId: "akashnet-2",
    accountNumber: 1n,
    bodyBytes: new Uint8Array(),
    authInfoBytes: new Uint8Array(),
  };
  await signer.signDirect("test-address", signDoc);
  expect(direct.signDirect).toHaveBeenCalledExactlyOnceWith(
    "test-address",
    signDoc,
  );
});

it.each([false, true])(
  "encodes a mobile transfer with the current account's mode, Ledger=%s",
  async (isNanoLedger) => {
    const { wallet, key, signClient } = mobileSession(String(!isNanoLedger));
    signClient.request.mockResolvedValueOnce({ ...key, isNanoLedger });
    const signer = await akashSigner(wallet);
    localStorage.removeItem("wallet-connect-v2-mobile-link");
    const method = isNanoLedger ? "keplr_signAmino" : "keplr_signDirect";
    signClient.request.mockResolvedValueOnce({ ...key, isNanoLedger });
    signClient.request.mockImplementationOnce(async ({ request }) => {
      expect(request.method).toBe(method);
      expect(request.params.signOptions).toEqual({
        preferNoSetMemo: true,
        preferNoSetFee: true,
      });
      return {
        signed: request.params.signDoc,
        signature: {
          pub_key: { type: "tendermint/PubKeySecp256k1", value: key.pubKey },
          signature: toBase64(new Uint8Array(64)),
        },
      };
    });
    const registry = sinkRegistry();
    const client = await SigningStargateClient.offline(signer, {
      registry,
      aminoTypes: sinkAminoTypes(),
    });
    const message = sinkMessage({
      sender: key.bech32Address,
      recipient: "11111111111111111111111111111111",
      amountUakt: "1000001",
    });
    const tx = await client.sign(
      key.bech32Address,
      [message],
      { amount: [{ denom: "uakt", amount: "25000" }], gas: "1000000" },
      "",
      { accountNumber: 1n, sequence: 2, chainId: wallet.chainId },
    );
    expect(
      AuthInfo.decode(tx.authInfoBytes).signerInfos[0].modeInfo?.single?.mode,
    ).toBe(
      isNanoLedger
        ? SignMode.SIGN_MODE_LEGACY_AMINO_JSON
        : SignMode.SIGN_MODE_DIRECT,
    );
    expect(TxBody.decode(tx.bodyBytes).messages).toEqual([
      { typeUrl: message.typeUrl, value: registry.encode(message) },
    ]);
    expect(signClient.request).toHaveBeenCalledTimes(3);
    await signer.getAccounts();
    expect(signClient.request).toHaveBeenCalledTimes(3);
  },
);

it.each([
  { device: "mobile", os: "ios", links: ["keplrwallet://wcV2"] },
  {
    device: "mobile",
    os: "android",
    links: [
      "intent://wcV2#Intent;package=com.chainapsis.keplr;scheme=keplrwallet;end;",
    ],
  },
  { device: "desktop", os: "macos", links: [] },
] as const)(
  "opens Keplr's fixed link on $device $os before requesting fresh account metadata",
  async ({ device, os, links }) => {
    const { wallet, key, signClient } = mobileSession("false");
    wallet.client.env = { device, os };
    // A WalletConnect explorer listing never chooses the link.
    wallet.client.appUrl.data = {
      native: "https://attacker.example/",
      universal: "https://attacker.example/",
    };
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    signClient.request.mockImplementationOnce(async () => {
      expect(open.mock.calls).toEqual(
        links.map((link) => [link, "_self", "noreferrer noopener"]),
      );
      return { ...key, isNanoLedger: true };
    });
    const signer = await akashSigner(wallet);
    expect(isOfflineDirectSigner(signer)).toBe(false);
  },
);

it("rejects an account switch hidden by the mobile session cache", async () => {
  const { wallet, key, signClient } = mobileSession("false");
  signClient.request.mockResolvedValue({
    ...key,
    bech32Address: "akash1qurswpc8qurswpc8qurswpc8qurswpc87g2aem",
    isNanoLedger: true,
  });
  await expect(akashSigner(wallet)).rejects.toThrow("Wallet account changed");
});

it("does not guess a signing mode when the mobile account query fails", async () => {
  const { wallet, signClient } = mobileSession("false");
  signClient.request.mockRejectedValue(new Error("Wallet unavailable"));
  await expect(akashSigner(wallet)).rejects.toThrow("Wallet unavailable");
});

it.each([undefined, "false"])(
  "does not treat an invalid live Ledger flag (%s) as a software account",
  async (isNanoLedger) => {
    const { wallet, key, signClient } = mobileSession("false");
    signClient.request.mockResolvedValue({ ...key, isNanoLedger });
    const getOfflineSigner = vi.spyOn(wallet.client, "getOfflineSigner");
    await expect(akashSigner(wallet)).rejects.toThrow();
    expect(getOfflineSigner).not.toHaveBeenCalled();
  },
);

it("does not obtain a signer after disconnection", async () => {
  const getOfflineSigner = vi.fn();
  await expect(
    akashSigner({
      client: mock<WalletClient>({ getOfflineSigner }),
      chainId: "akashnet-2",
      isWalletConnected: false,
    }),
  ).rejects.toThrow("Wallet disconnected");
  expect(getOfflineSigner).not.toHaveBeenCalled();
});

it("recognizes Ledger when pairing JSON encoded its flag as a boolean", async () => {
  const { wallet, key, signClient } = mobileSession(true, "keys");
  signClient.request.mockResolvedValue({ ...key, isNanoLedger: true });
  const signer = await akashSigner(wallet);
  expect(isOfflineDirectSigner(signer)).toBe(false);
});

it("stops a mobile software-to-Ledger switch before requesting direct signing", async () => {
  const { wallet, key, signClient } = mobileSession("false");
  signClient.request.mockResolvedValueOnce({ ...key, isNanoLedger: false });
  const signer = await akashSigner(wallet);
  signClient.request.mockResolvedValue({ ...key, isNanoLedger: true });
  if (!isOfflineDirectSigner(signer)) throw new Error("Expected direct signer");
  await expect(
    signer.signDirect(key.bech32Address, {
      chainId: wallet.chainId,
      accountNumber: 1n,
      bodyBytes: new Uint8Array(),
      authInfoBytes: new Uint8Array(),
    }),
  ).rejects.toThrow("signing account changed");
  expect(
    signClient.request.mock.calls.map(([request]) => request.request.method),
  ).toEqual(["keplr_getKey", "keplr_getKey"]);
  const retry = await akashSigner(wallet);
  expect(isOfflineDirectSigner(retry)).toBe(false);
});

it("stops a Ledger-to-software switch before requesting Amino signing", async () => {
  const { wallet, key, signClient } = mobileSession("true");
  signClient.request.mockResolvedValueOnce({ ...key, isNanoLedger: true });
  const signer = await akashSigner(wallet);
  signClient.request.mockResolvedValue({ ...key, isNanoLedger: false });
  if (isOfflineDirectSigner(signer)) throw new Error("Expected Amino signer");
  await expect(
    signer.signAmino(key.bech32Address, {
      chain_id: wallet.chainId,
      account_number: "1",
      sequence: "2",
      fee: { amount: [], gas: "1" },
      msgs: [],
      memo: "",
    }),
  ).rejects.toThrow("signing account changed");
  expect(
    signClient.request.mock.calls.map(([request]) => request.request.method),
  ).toEqual(["keplr_getKey", "keplr_getKey"]);
});

it("stops a WalletConnect session replacement before requesting a signature", async () => {
  const { wallet, key, signClient, session } = mobileSession("false");
  signClient.request.mockResolvedValue({ ...key, isNanoLedger: false });
  const signer = await akashSigner(wallet);
  session.topic = "replacement-session";
  if (!isOfflineDirectSigner(signer)) throw new Error("Expected direct signer");
  await expect(
    signer.signDirect(key.bech32Address, {
      chainId: wallet.chainId,
      accountNumber: 1n,
      bodyBytes: new Uint8Array(),
      authInfoBytes: new Uint8Array(),
    }),
  ).rejects.toThrow("connection changed");
  expect(signClient.request).toHaveBeenCalledTimes(1);
});

it("retains the disconnection check after approval without another mobile account request", async () => {
  const { wallet, key, signClient } = mobileSession("false");
  signClient.request.mockResolvedValue({ ...key, isNanoLedger: false });
  const signer = await akashSigner(wallet);
  await signer.getAccounts();
  expect(signClient.request).toHaveBeenCalledTimes(1);
  wallet.isWalletConnected = false;
  await expect(signer.getAccounts()).rejects.toThrow("connection changed");
  expect(signClient.request).toHaveBeenCalledTimes(1);
});

it.each(["account", "mode", "disconnect", "client"])(
  "stops a native wallet %s change before sending the signature request",
  async (change) => {
    const key = {
      name: "Test account",
      algo: "secp256k1",
      pubKey: new Uint8Array(33),
      address: new Uint8Array(20),
      bech32Address: "akash1qyqszqgpqyqszqgpqyqszqgpqyqszqgp7hm4m8",
      isNanoLedger: false,
      isKeystone: false,
      ethereumHexAddress: "0x0000000000000000000000000000000000000000",
    };
    const provider = mock<Keplr>({ getKey: async () => key });
    const client = new KeplrClient(provider);
    const wallet = { client, chainId: "akashnet-2", isWalletConnected: true };
    const signer = await akashSigner(wallet);
    if (change === "account")
      key.bech32Address = "akash1qurswpc8qurswpc8qurswpc8qurswpc87g2aem";
    if (change === "mode") key.isNanoLedger = true;
    if (change === "disconnect") wallet.isWalletConnected = false;
    if (change === "client") wallet.client = new KeplrClient(provider);
    if (!isOfflineDirectSigner(signer))
      throw new Error("Expected direct signer");
    await expect(
      signer.signDirect("akash1qyqszqgpqyqszqgpqyqszqgpqyqszqgp7hm4m8", {
        chainId: wallet.chainId,
        accountNumber: 1n,
        bodyBytes: new Uint8Array(),
        authInfoBytes: new Uint8Array(),
      }),
    ).rejects.toThrow(/changed/);
    expect(provider.signDirect).not.toHaveBeenCalled();
    expect(provider.signAmino).not.toHaveBeenCalled();
  },
);

it("rejects native Keplr metadata that omits its signing capability", async () => {
  const getKey = vi.fn().mockResolvedValue({
    bech32Address: "akash1qyqszqgpqyqszqgpqyqszqgpqyqszqgp7hm4m8",
    pubKey: new Uint8Array(33),
    algo: "secp256k1",
  });
  const provider = mock<Keplr>({ getKey });
  await expect(
    akashSigner({
      client: new KeplrClient(provider),
      chainId: "akashnet-2",
      isWalletConnected: true,
    }),
  ).rejects.toThrow("signing account is unavailable");
});
