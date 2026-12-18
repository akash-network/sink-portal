import type { ChainRecord } from "@cosmos-kit/core";
import type { Keplr } from "@keplr-wallet/provider-extension";

// Cosmos Kit calls this when the extension needs to add the configured chain.
// Only the portal's Akash network and its single AKT asset are supported.
export function chainRegistryChainToKeplr(
  chain: NonNullable<ChainRecord["chain"]>,
  lists: NonNullable<ChainRecord["assetList"]>[],
): Parameters<Keplr["experimentalSuggestChain"]>[0] {
  const rpc = chain.apis?.rpc?.[0]?.address;
  const rest = chain.apis?.rest?.[0]?.address;
  const asset = lists
    .find((list) => list.chain_name === chain.chain_name)
    ?.assets.find((item) => item.base === "uakt");
  const display = asset?.denom_units.find(
    (unit) => unit.denom === asset.display,
  );
  const fee = chain.fees?.fee_tokens.find((token) => token.denom === "uakt");
  if (
    chain.chain_name !== "akash" ||
    chain.bech32_prefix !== "akash" ||
    !chain.chain_id ||
    !chain.pretty_name ||
    chain.slip44 === undefined ||
    !rpc ||
    !rest ||
    !asset ||
    !display ||
    fee?.low_gas_price === undefined ||
    fee.average_gas_price === undefined ||
    fee.high_gas_price === undefined
  ) {
    throw new Error("Incomplete or unsupported Akash chain configuration");
  }

  const currency = {
    coinDenom: asset.symbol,
    coinMinimalDenom: asset.base,
    coinDecimals: display.exponent,
  };
  const gasPriceStep = {
    low: fee.low_gas_price,
    average: fee.average_gas_price,
    high: fee.high_gas_price,
  };
  return {
    rpc,
    rest,
    chainId: chain.chain_id,
    chainName: chain.pretty_name,
    bip44: { coinType: chain.slip44 },
    bech32Config: {
      bech32PrefixAccAddr: "akash",
      bech32PrefixAccPub: "akashpub",
      bech32PrefixValAddr: "akashvaloper",
      bech32PrefixValPub: "akashvaloperpub",
      bech32PrefixConsAddr: "akashvalcons",
      bech32PrefixConsPub: "akashvalconspub",
    },
    currencies: [currency],
    stakeCurrency: currency,
    feeCurrencies: [{ ...currency, gasPriceStep }],
    features: [],
  };
}
