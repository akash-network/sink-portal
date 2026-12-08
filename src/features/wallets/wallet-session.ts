import {
  isOfflineDirectSigner,
  type OfflineSigner,
} from "@cosmjs/proto-signing";
import type { ChainWalletBase } from "@cosmos-kit/core";
import { KeplrClient } from "@cosmos-kit/keplr-extension";
import { WCClient } from "@cosmos-kit/walletconnect";
import { z } from "zod";

const keplrAccount = z.object({
  bech32Address: z.string(),
  isNanoLedger: z.boolean(),
});
const nativeAccount = z.object({
  address: z.string(),
  isNanoLedger: z.boolean(),
});

// Keplr's WalletConnect client opens these fixed links before each request
// (KeplrClient stores them as wallet-connect-v2-mobile-link).
function keplrLink(env: WCClient["env"]) {
  return env?.os === "android"
    ? "intent://wcV2#Intent;package=com.chainapsis.keplr;scheme=keplrwallet;end;"
    : "keplrwallet://wcV2";
}

export async function akashSigner(
  wallet: Pick<ChainWalletBase, "client" | "chainId" | "isWalletConnected">,
): Promise<OfflineSigner> {
  const client = wallet.client;
  if (!wallet.isWalletConnected || !client.getOfflineSigner)
    throw new Error("Wallet disconnected. Connect again.");
  const chainId = wallet.chainId;
  const mobile =
    client instanceof WCClient && client.walletInfo.name === "keplr-mobile"
      ? client
      : undefined;
  const topic = mobile?.signClient?.session.getAll().at(-1)?.topic;
  const connected = () => {
    if (
      !wallet.isWalletConnected ||
      wallet.client !== client ||
      wallet.chainId !== chainId ||
      (mobile && mobile.signClient?.session.getAll().at(-1)?.topic !== topic)
    )
      throw new Error(
        "Wallet connection changed. Reconnect and review the transfer.",
      );
  };
  const readAccount = async () => {
    connected();
    const account = await client.getAccount?.(chainId);
    if (mobile) {
      // Keplr's getAccount can return stale pairing metadata, including a false Ledger flag.
      const session = mobile.signClient?.session.getAll().at(-1);
      if (
        !mobile.signClient ||
        !session ||
        !account ||
        !session.namespaces.cosmos?.accounts.includes(
          `cosmos:${chainId}:${account.address}`,
        )
      )
        throw new Error("Wallet disconnected. Connect again.");
      // openApp would take its link from the WalletConnect explorer listing.
      if (mobile.isMobile)
        window.open(keplrLink(mobile.env), "_self", "noreferrer noopener");
      const result = keplrAccount.safeParse(
        await mobile.signClient.request({
          topic: session.topic,
          chainId: `cosmos:${chainId}`,
          request: { method: "keplr_getKey", params: { chainId } },
        }),
      );
      connected();
      if (!result.success)
        throw new Error(
          "Wallet signing account is unavailable. Reconnect and try again.",
        );
      const current = result.data;
      if (current.bech32Address !== account.address)
        throw new Error(
          "Wallet account changed. Reconnect and review the transfer.",
        );
      return {
        address: current.bech32Address,
        isNanoLedger: current.isNanoLedger,
      };
    }
    connected();
    if (client instanceof KeplrClient) {
      const result = nativeAccount.safeParse(account);
      if (!result.success)
        throw new Error(
          "Wallet signing account is unavailable. Reconnect and try again.",
        );
      return result.data;
    }
    return account;
  };
  const account = await readAccount();
  const signer = await client.getOfflineSigner(
    chainId,
    account?.isNanoLedger ? "amino" : "direct",
  );
  const getAccounts = async () => {
    connected();
    const accounts = await signer.getAccounts();
    connected();
    return accounts;
  };
  const checkAccount = async (address: string) => {
    const current = await readAccount();
    if (
      current?.address !== account?.address ||
      (current && current.address !== address) ||
      current?.isNanoLedger !== account?.isNanoLedger
    )
      throw new Error(
        "Wallet signing account changed. Review and submit the transfer again.",
      );
  };
  if (isOfflineDirectSigner(signer))
    return {
      getAccounts,
      signDirect: async (address, signDoc) => {
        await checkAccount(address);
        connected();
        if (mobile) {
          const response = await mobile.signDirect(
            chainId,
            address,
            signDoc,
            mobile.defaultSignOptions,
          );
          return {
            ...response,
            signed: {
              ...response.signed,
              accountNumber: BigInt(response.signed.accountNumber.toString()),
            },
          };
        }
        return signer.signDirect(address, signDoc);
      },
    };
  return {
    getAccounts,
    signAmino: async (address, signDoc) => {
      await checkAccount(address);
      connected();
      if (mobile)
        return mobile.signAmino(
          chainId,
          address,
          signDoc,
          mobile.defaultSignOptions,
        );
      return signer.signAmino(address, signDoc);
    },
  };
}

export interface AkashWalletSession {
  id: string;
  name: string;
  connect(): Promise<void>;
  getSigner(): Promise<OfflineSigner>;
  disconnect(): Promise<void>;
}
