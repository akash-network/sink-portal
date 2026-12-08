import { afterEach, describe, expect, it } from "vitest";
import {
  parseDraft,
  saveDraft,
  takeDraft,
  mobileWalletUrl,
} from "./wallet-draft";
import { walletNetwork } from "../../../e2e/fixture/wallet-network";
import {
  otherSolanaDestination,
  solanaDestination,
} from "../../../e2e/fixture/wallet/test-wallets";
import { checkDestination } from "../../lib/model";

const config = walletNetwork();
const now = Date.now();
const draft = {
  networkKey: config.network.networkKey,
  recipient: solanaDestination(),
  amountUakt: "2000000",
  expiresAt: now + 60_000,
};
afterEach(() => {
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});
describe("unsigned wallet handoff", () => {
  it("accepts a bounded draft for this exact network", () => {
    expect(parseDraft(JSON.stringify(draft), draft.networkKey, now)).toEqual(
      draft,
    );
  });
  it.each([
    { ...draft, networkKey: "another-network" },
    { ...draft, expiresAt: now },
    { ...draft, expiresAt: now + 31 * 60_000 },
    { ...draft, recipient: "not-an-address" },
    { ...draft, amountUakt: "-1" },
  ])("rejects expired, malformed or different-network input", (value) => {
    expect(parseDraft(JSON.stringify(value), draft.networkKey, now)).toBeNull();
  });
  it("consumes storage once and never restores a signer or signed transaction", () => {
    saveDraft(draft);
    expect(takeDraft(draft.networkKey)).toEqual(draft);
    expect(takeDraft(draft.networkKey)).toBeNull();
    expect(
      parseDraft(
        JSON.stringify({ ...draft, signer: "attacker", signedTx: "bytes" }),
        draft.networkKey,
        now,
      ),
    ).toEqual(draft);
  });
  it("lets a link suggest only an amount and never replace this tab's draft", () => {
    const link = `#wallet?${new URLSearchParams({ draft: JSON.stringify(draft) })}`;
    history.replaceState(null, "", link);
    expect(takeDraft(draft.networkKey)).toMatchObject({
      recipient: "",
      amountUakt: "2000000",
    });
    expect(location.hash).toBe("#transfer");
    const own = {
      ...draft,
      recipient: otherSolanaDestination(),
      amountUakt: "5",
    };
    saveDraft(own);
    history.replaceState(null, "", link);
    expect(takeDraft(draft.networkKey)).toEqual(own);
  });
  it.each(["Phantom", "Solflare"] as const)(
    "opens the same portal inside %s with only an unsigned amount",
    (wallet) => {
      // A path that parses as another host must not move the handoff off this origin.
      history.replaceState(null, "", `${location.origin}//evil.example/`);
      const url = new URL(
        mobileWalletUrl(
          wallet,
          {
            config,
            amount: 2000000n,
            destination: {
              text: draft.recipient,
              source: "paste",
              wallet: null,
              check: checkDestination(draft.recipient),
            },
          },
          location.origin,
        ),
      );
      const target = new URL(
        decodeURIComponent(
          url.pathname.slice(url.pathname.indexOf("browse/") + 7),
        ),
      );
      expect(target.origin).toBe(location.origin);
      expect(target.pathname).toBe("/");
      const sent: unknown = JSON.parse(
        new URLSearchParams(target.hash.slice("#wallet?".length)).get(
          "draft",
        ) ?? "null",
      );
      expect(sent).toMatchObject({ recipient: "", amountUakt: "2000000" });
      history.replaceState(null, "", target.href);
      expect(takeDraft(draft.networkKey)).toMatchObject({
        recipient: "",
        amountUakt: "2000000",
      });
      expect(location.hash).toBe("#transfer");
    },
  );
});
