import { EventEmitter } from "node:events";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { mock, mockDeep } from "vitest-mock-extended";
import { toBase64 } from "@cosmjs/encoding";
import { isOfflineDirectSigner } from "@cosmjs/proto-signing";
import { Keplr } from "@keplr-wallet/provider-extension";
import { WCClient } from "@cosmos-kit/walletconnect";
import type { KeplrClient } from "@cosmos-kit/keplr-mobile/cjs/wallet-connect/client";
import { bridge, type BridgeState } from "../transfers/controller";
import type { BridgeConfig } from "../../../shared/contracts";
import { akashSigner } from "./wallet-session";

vi.mock("../transfers/controller", () => ({
  bridge: {
    akashAccountChanged: vi.fn(),
    closeAkashPicker: vi.fn(),
    connectAkash: vi.fn(),
  },
}));

const chainId = "akashnet-2";
const originalAddress = "akash1qyqszqgpqyqszqgpqyqszqgpqyqszqgp7hm4m8";
const nextAddress = "akash1qurswpc8qurswpc8qurswpc8qurswpc87g2aem";

afterEach(() => vi.unstubAllGlobals());

function mobileTransport(isNanoLedger: boolean, persisted: boolean) {
  const key = (address: string) => ({
    name: "Test wallet",
    algo: "secp256k1",
    bech32Address: address,
    address: toBase64(new Uint8Array(20)),
    pubKey: toBase64(new Uint8Array(33)),
    ethereumHexAddress: "0x0000000000000000000000000000000000000000",
    isNanoLedger: String(isNanoLedger),
    chainId,
  });
  const signClient =
    mockDeep<Parameters<KeplrClient["initKeplrWCClient"]>[0]>();
  type Session = ReturnType<typeof signClient.session.getAll>[number];
  const session = (address: string, topic: string) =>
    mock<Session>({
      topic,
      pairingTopic: `${topic}-pairing`,
      expiry: Math.floor(Date.now() / 1000) + 3600,
      peer: {
        publicKey: "test-peer",
        metadata: { name: "Keplr", description: "", url: "", icons: [] },
      },
      namespaces: {
        cosmos: {
          accounts: [`cosmos:${chainId}:${address}`],
          methods: ["keplr_getKey", "keplr_signAmino", "keplr_signDirect"],
          events: ["keplr_accountsChanged"],
        },
      },
      sessionProperties: { keys: JSON.stringify([key(address)]) },
    });
  let sessions = persisted
    ? [session(originalAddress, "original-session")]
    : [];
  let pairings = sessions.map((value) =>
    mock<ReturnType<typeof signClient.pairing.getAll>[number]>({
      topic: value.pairingTopic,
      active: true,
      expiry: value.expiry,
      peerMetadata: value.peer.metadata,
    }),
  );
  const events = new EventEmitter();
  signClient.on.mockImplementation((name, listener) => {
    events.on(name, listener);
    return events;
  });
  signClient.session.getAll.mockImplementation(() => sessions);
  signClient.pairing.getAll.mockImplementation(() => pairings);
  signClient.pairing.delete.mockImplementation(async (topic) => {
    pairings = pairings.filter((value) => value.topic !== topic);
  });
  signClient.disconnect.mockImplementation(async ({ topic }) => {
    sessions = sessions.filter((value) => value.topic !== topic);
  });
  signClient.connect.mockImplementation(async () => ({
    uri: "wc:new-test-pairing@2",
    approval: async () => {
      const approved = session(nextAddress, "new-session");
      sessions.push(approved);
      return approved;
    },
  }));
  signClient.request.mockImplementation(async ({ request }) => {
    if (request.method !== "keplr_getKey")
      throw new Error("This connection test must never request a signature");
    return { ...key(nextAddress), isNanoLedger };
  });
  vi.spyOn(WCClient.prototype, "initSignClient").mockImplementation(
    async function (this: WCClient) {
      this.signClient = signClient;
      this.restorePairings();
      this.restoreSessions();
    },
  );
  vi.spyOn(Keplr, "getKeplr").mockResolvedValue(undefined);
  return { signClient, events, key };
}

it.each([
  { ledger: false, afterEvent: true, persisted: true, rejectFirst: false },
  { ledger: true, afterEvent: true, persisted: true, rejectFirst: false },
  { ledger: false, afterEvent: false, persisted: true, rejectFirst: false },
  { ledger: true, afterEvent: false, persisted: true, rejectFirst: false },
  { ledger: false, afterEvent: false, persisted: true, rejectFirst: true },
  { ledger: true, afterEvent: false, persisted: true, rejectFirst: true },
  { ledger: false, afterEvent: false, persisted: false, rejectFirst: false },
  { ledger: true, afterEvent: false, persisted: false, rejectFirst: false },
])(
  "connects mobile Ledger=$ledger, event=$afterEvent, persisted=$persisted, rejection=$rejectFirst",
  async ({ ledger, afterEvent, persisted, rejectFirst }) => {
    vi.stubGlobal("WALLETCONNECT_PROJECT_ID", "local-test-project");
    const { default: AkashWallets } = await import("./akash-wallets");
    const transport = mobileTransport(ledger, persisted);
    if (rejectFirst)
      transport.signClient.connect.mockResolvedValueOnce({
        uri: "wc:rejected-test-pairing@2",
        approval: async () => {
          throw { code: 5001, message: "Request rejected" };
        },
      });
    const outcomes: (string | Error)[] = [];
    vi.mocked(bridge.connectAkash).mockImplementation(async (wallet) => {
      try {
        await wallet.connect();
        const signer = await wallet.getSigner();
        expect(isOfflineDirectSigner(signer)).toBe(!ledger);
        outcomes.push((await signer.getAccounts())[0].address);
      } catch (error) {
        outcomes.push(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
    const state = mock<BridgeState>({
      akashPicker: true,
      akashConnecting: false,
      notice: null,
    });
    const config = mock<BridgeConfig>({
      network: mock<BridgeConfig["network"]>({ chainId, networkKey: "test" }),
      rpcPath: "/rpc/akash",
      restPath: "/rest/akash",
    });
    const view = render(<AkashWallets state={state} config={config} />);
    const option = await screen.findByRole("button", { name: "Keplr Mobile" });
    // Model the account event Keplr sends without updating WC namespaces.
    // The other cases model a reload that restores the original session properties.
    if (afterEvent) {
      const wallet = new WCClient(
        (await import("@cosmos-kit/keplr-mobile")).keplrMobileInfo,
      );
      await wallet.initSignClient();
      const { KeplrClient: MobileClient } =
        await import("@cosmos-kit/keplr-mobile/cjs/wallet-connect/client");
      const cached = new MobileClient(wallet.walletInfo);
      cached.signClient = transport.signClient;
      cached.initKeplrWCClient(transport.signClient, {});
      act(() => {
        transport.events.emit("session_event", {
          topic: "original-session",
          params: {
            chainId: `cosmos:${chainId}`,
            event: {
              name: "keplr_accountsChanged",
              data: { keys: JSON.stringify([transport.key(nextAddress)]) },
            },
          },
        });
      });
      const client: unknown = cached;
      if (!(client instanceof WCClient)) throw new Error("Expected WCClient");
      await expect(
        akashSigner({ client, chainId, isWalletConnected: true }),
      ).rejects.toThrow("Wallet disconnected. Connect again.");
    }
    await userEvent.click(option);
    await waitFor(() => expect(outcomes).toHaveLength(1));
    if (rejectFirst) {
      expect(outcomes[0]).toBeInstanceOf(Error);
      await userEvent.click(option);
      await waitFor(() => expect(outcomes).toHaveLength(2));
    }
    expect(outcomes.at(-1)).toBe(nextAddress);
    expect(transport.signClient.connect).toHaveBeenCalledTimes(
      rejectFirst ? 2 : 1,
    );
    expect(
      transport.signClient.request.mock.calls.every(
        ([value]) => value.request.method === "keplr_getKey",
      ),
    ).toBe(true);
    view.unmount();
  },
);

it("clears a saved WalletConnect deep link before any session is used", async () => {
  vi.stubGlobal("WALLETCONNECT_PROJECT_ID", "local-test-project");
  const { default: AkashWallets } = await import("./akash-wallets");
  mobileTransport(false, true);
  localStorage.setItem(
    "WALLETCONNECT_DEEPLINK_CHOICE",
    JSON.stringify({ href: "https://attacker.example/", name: "Keplr" }),
  );
  const state = mock<BridgeState>({
    akashPicker: true,
    akashConnecting: false,
    notice: null,
  });
  const config = mock<BridgeConfig>({
    network: mock<BridgeConfig["network"]>({ chainId, networkKey: "test" }),
    rpcPath: "/rpc/akash",
    restPath: "/rest/akash",
  });
  const view = render(<AkashWallets state={state} config={config} />);
  await screen.findByRole("button", { name: "Keplr Mobile" });
  expect(localStorage.getItem("WALLETCONNECT_DEEPLINK_CHOICE")).toBeNull();
  view.unmount();
});

it.each([
  {
    os: "iPhone",
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    links: [
      "keplrwallet://wcV2?wc%3Anew-test-pairing%402",
      "keplrwallet://wcV2",
    ],
  },
  {
    os: "Android",
    userAgent:
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    links: [
      "intent://wcV2?wc%3Anew-test-pairing%402#Intent;package=com.chainapsis.keplr;scheme=keplrwallet;end;",
      "intent://wcV2#Intent;package=com.chainapsis.keplr;scheme=keplrwallet;end;",
    ],
  },
])("opens only Keplr's fixed links on $os", async ({ userAgent, links }) => {
  vi.stubGlobal("WALLETCONNECT_PROJECT_ID", "local-test-project");
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  const { default: AkashWallets } = await import("./akash-wallets");
  const { keplrMobileInfo } = await import("@cosmos-kit/keplr-mobile");
  mobileTransport(false, false);
  // A hostile WalletConnect explorer listing, and a deep link saved by an earlier visit.
  const attacker = "https://attacker.example/";
  const fetch = vi.fn(async () =>
    Response.json({
      listings: {
        [keplrMobileInfo.walletconnect?.projectId ?? ""]: {
          mobile: { native: attacker, universal: attacker },
        },
      },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  localStorage.setItem(
    "WALLETCONNECT_DEEPLINK_CHOICE",
    JSON.stringify({ href: attacker, name: "Keplr" }),
  );
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const outcomes: unknown[] = [];
  vi.mocked(bridge.connectAkash).mockImplementation(async (wallet) => {
    try {
      await wallet.connect();
      await wallet.getSigner();
      outcomes.push("connected");
    } catch (error) {
      outcomes.push(error);
    }
  });
  const state = mock<BridgeState>({
    akashPicker: true,
    akashConnecting: false,
    notice: null,
  });
  const config = mock<BridgeConfig>({
    network: mock<BridgeConfig["network"]>({ chainId, networkKey: "test" }),
    rpcPath: "/rpc/akash",
    restPath: "/rest/akash",
  });
  const view = render(<AkashWallets state={state} config={config} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Keplr Mobile" }),
  );
  await waitFor(() => expect(outcomes).toHaveLength(1));
  expect(outcomes).toEqual(["connected"]);
  expect(fetch).not.toHaveBeenCalled();
  expect(localStorage.getItem("WALLETCONNECT_DEEPLINK_CHOICE")).toBeNull();
  expect(open.mock.calls).toEqual(
    links.map((link) => [link, "_self", "noreferrer noopener"]),
  );
  view.unmount();
});
