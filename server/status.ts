import { web3 } from "@coral-xyz/anchor";
import type { BridgeConfig } from "../shared/contracts";
import type { PortalConfig } from "./config";
import { bridgeConfig } from "./receipts";
import { upstreamFetch } from "./upstream";

export async function portalStatus(
  config: PortalConfig,
  checked?: BridgeConfig,
) {
  const verified = checked ?? (await bridgeConfig(config));
  const solana = new web3.Connection(config.solana.rpcUrl, {
    commitment: "finalized",
    disableRetryOnRateLimit: true,
    fetch: upstreamFetch(12_000),
  });
  return {
    checkedAt: verified.checkedAt,
    ...verified.network,
    akashHeight: verified.akashHeight,
    solanaSlot: await solana.getSlot("finalized"),
    endpoints: {
      akash: `${config.origin}/rpc/akash`,
      akashRest: `${config.origin}/rest/akash`,
    },
    services: [
      { name: "Akash RPC", running: true },
      { name: "Solana RPC", running: true },
    ],
    reconciliation: null,
  };
}
