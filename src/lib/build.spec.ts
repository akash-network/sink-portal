import { afterEach, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { OfflineDirectSigner } from "@cosmjs/proto-signing";
import { toBech32 } from "@cosmjs/encoding";
import type { SigningStargateClient } from "@cosmjs/stargate";
import { TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import type { BridgeConfig } from "../../shared/contracts";
import { signDeposit, type Intent } from "../features/transfers/bridge";
import { assertCurrentBuild } from "./build";

const id = "a".repeat(64);
afterEach(() => vi.unstubAllGlobals());

it("checks the running build against an uncached deployment manifest", async () => {
  vi.stubGlobal("PORTAL_BUILD_ID", id);
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id })));
  vi.stubGlobal("fetch", fetch);
  await assertCurrentBuild();
  expect(fetch).toHaveBeenCalledWith("/build.json", {
    cache: "no-store",
    signal: expect.any(AbortSignal),
  });
});

it.each([{ id: "b".repeat(64) }, { error: "not found" }])(
  "prevents an old or unverified build from requesting a signature: %j",
  async (manifest) => {
    vi.stubGlobal("PORTAL_BUILD_ID", id);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify(manifest))),
    );
    const address = toBech32("akash", new Uint8Array(20).fill(1));
    const signer = mock<OfflineDirectSigner>({
      getAccounts: async () => [
        { address, algo: "secp256k1", pubkey: new Uint8Array(33) },
      ],
    });
    const client = mock<SigningStargateClient>({
      getChainId: async () => "akashnet-2",
    });
    const intent = mock<Intent>({
      sender: address,
      config: mock<BridgeConfig>({
        network: mock<BridgeConfig["network"]>({ chainId: "akashnet-2" }),
      }),
    });
    await expect(signDeposit(client, signer, intent)).rejects.toThrow(
      /Reload this page/,
    );
    expect(client.sign).not.toHaveBeenCalled();
    expect(signer.signDirect).not.toHaveBeenCalled();
  },
);

it("requires a reload when the deployed build cannot be checked", async () => {
  vi.stubGlobal("PORTAL_BUILD_ID", id);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Offline")));
  await expect(assertCurrentBuild()).rejects.toThrow(
    "Could not check for portal updates",
  );
});

it("allows the current build to request a signature", async () => {
  vi.stubGlobal("PORTAL_BUILD_ID", id);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ id }))),
  );
  const address = toBech32("akash", new Uint8Array(20).fill(1));
  const signer = mock<OfflineDirectSigner>({
    getAccounts: async () => [
      { address, algo: "secp256k1", pubkey: new Uint8Array(33) },
    ],
  });
  const tx = TxRaw.fromPartial({ signatures: [new Uint8Array(64)] });
  const sign = vi.fn<SigningStargateClient["sign"]>().mockResolvedValue(tx);
  const client = mock<SigningStargateClient>({
    getChainId: async () => "akashnet-2",
    sign,
  });
  const intent = mock<Intent>({
    sender: address,
    recipient: "11111111111111111111111111111111",
    amountUakt: "1000001",
    config: mock<BridgeConfig>({
      network: mock<BridgeConfig["network"]>({ chainId: "akashnet-2" }),
      fee: { amountUakt: "25000", gas: "1000000" },
    }),
  });
  expect(await signDeposit(client, signer, intent)).toBe(tx);
  expect(client.sign).toHaveBeenCalledTimes(1);
});

it("does not require a build manifest in the development server", async () => {
  vi.stubGlobal("PORTAL_BUILD_ID", undefined);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await assertCurrentBuild();
  expect(fetch).not.toHaveBeenCalled();
});
