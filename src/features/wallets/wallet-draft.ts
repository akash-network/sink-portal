import type { BridgeState } from "../transfers/controller";
import { publicKey, uint } from "../../lib/model";

const key = "sink:unsigned-wallet-draft";
const lifetime = 30 * 60_000;
export interface WalletDraft {
  networkKey: string;
  recipient: string;
  amountUakt: string;
  expiresAt: number;
}
export function draftFromState(
  state: Pick<BridgeState, "config" | "destination" | "amount">,
  now = Date.now(),
): WalletDraft | null {
  if (!state.config) return null;
  return {
    networkKey: state.config.network.networkKey,
    recipient:
      state.destination.check.state === "valid"
        ? state.destination.check.address
        : "",
    amountUakt: state.amount?.toString() ?? "",
    expiresAt: now + lifetime,
  };
}
export function parseDraft(
  text: string,
  networkKey: string,
  now = Date.now(),
): WalletDraft | null {
  if (text.length > 4096) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (
      !value ||
      typeof value !== "object" ||
      !("networkKey" in value) ||
      value.networkKey !== networkKey ||
      !("expiresAt" in value) ||
      typeof value.expiresAt !== "number" ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= now ||
      value.expiresAt > now + lifetime ||
      !("recipient" in value) ||
      typeof value.recipient !== "string" ||
      !("amountUakt" in value) ||
      typeof value.amountUakt !== "string"
    )
      return null;
    return {
      networkKey,
      recipient: value.recipient ? publicKey(value.recipient, true) : "",
      amountUakt: value.amountUakt ? uint(value.amountUakt) : "",
      expiresAt: value.expiresAt,
    };
  } catch {
    return null;
  }
}
export function saveDraft(draft: WalletDraft | null) {
  try {
    if (draft && (draft.recipient || draft.amountUakt))
      sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    /* Draft persistence is optional; signed history remains mandatory. */
  }
}
export function takeDraft(networkKey: string): WalletDraft | null {
  let link: string | null = null;
  if (location.hash.startsWith("#wallet?")) {
    link = new URLSearchParams(location.hash.slice("#wallet?".length)).get(
      "draft",
    );
    history.replaceState(
      null,
      "",
      `${location.pathname}${location.search}#transfer`,
    );
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }
  let session: string | null = null;
  try {
    session = sessionStorage.getItem(key);
  } catch {
    /* Storage may be unavailable. */
  }
  saveDraft(null);
  // This tab's own draft wins. Anyone can write a link, so a link only suggests an
  // amount; the destination comes from this browser.
  const own = session ? parseDraft(session, networkKey) : null;
  if (own) return own;
  const draft = link ? parseDraft(link, networkKey) : null;
  return draft && { ...draft, recipient: "" };
}
export function mobileWalletUrl(
  wallet: "Phantom" | "Solflare",
  state: Pick<BridgeState, "config" | "destination" | "amount">,
  origin = location.origin,
): string {
  const draft = draftFromState(state);
  // The app is served at "/". A path such as "//host/" would resolve to another origin.
  const target = new URL("/", origin);
  target.hash = draft
    ? `wallet?${new URLSearchParams({ draft: JSON.stringify({ ...draft, recipient: "" }) })}`
    : "transfer";
  const base =
    wallet === "Phantom"
      ? "https://phantom.com/ul/browse/"
      : "https://solflare.com/ul/v1/browse/";
  return `${base}${encodeURIComponent(target.href)}?ref=${encodeURIComponent(origin)}`;
}
