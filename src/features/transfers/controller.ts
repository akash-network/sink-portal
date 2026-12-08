import type {
  ConnectorClient,
  WalletConnectorId,
} from "@solana/connector/headless";
import type { OfflineSigner } from "@cosmjs/proto-signing";
import { draftFromState, saveDraft, takeDraft } from "../wallets/wallet-draft";
import type { AkashWalletSession } from "../wallets/wallet-session";
import type {
  BridgeConfig,
  BridgeReceipt,
  SavedSubmission,
  TransferHistory,
} from "../../../shared/contracts";
import {
  LEGACY_STORAGE_KEY,
  STORAGE_KEY,
  checkDiscovered,
  loadSubmissions,
  mergeDiscovered,
  readBalance,
  saveSubmission,
  signDeposit,
  signerAddress,
  signingClient,
  submitIntent,
} from "./bridge";
import {
  amountStyle,
  api,
  checkAmount,
  checkDestination,
  clientPause,
  formatAmount,
  fresh,
  matchReceipt,
  message,
  parseAmount,
  parseConfig,
  parseHistory,
  parseLookup,
  parseReceipt,
  parseRecipient,
  parseStatus,
  publicKey,
  serverNow,
  syncServerClock,
  type DeveloperStatus,
} from "../../lib/model";
import {
  displayAmount,
  recordLink,
  shortenIdentifier,
  transactionLink,
  transferKey,
  transferBounds,
  submissionId,
  submissionLookup,
  transferStatus,
  setAmountStyle,
  visibleTransfers,
  type TransferObservation,
} from "./transfers";

// Amounts use the browser locale's decimal mark for input and display.
const style = amountStyle(
  typeof navigator === "undefined" ? undefined : navigator.language,
);
setAmountStyle(style);

const secure =
  window.isSecureContext &&
  (location.protocol === "https:" ||
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1");
let config: BridgeConfig | null = null;
let signer: OfflineSigner | null = null;
let sender: string | null = null;
let balance: bigint | null = null;
let generation = 0;
let phase: "idle" | "preparing" | "signing" | "submitting" = "idle";
let akashConnecting = false;
let akashAttempt = 0;
let akashWallet: AkashWalletSession | null = null;
let akashPicker = false;
let solanaConnecting: string | null = null;
let solana: {
  name: string;
  client: ConnectorClient;
  id: WalletConnectorId;
} | null = null;
let unwatchSolana: (() => void) | undefined;
export type DestinationSource = "wallet" | "paste" | "retry";
let destination: {
  text: string;
  source: DestinationSource | null;
  wallet: string | null;
} = { text: "", source: null, wallet: null };
let retryOf = "";
let submissions: SavedSubmission[] = [];
let historyError = "";
export type NoticeScope = "akash" | "solana" | "transfer" | "general";
let notice: {
  scope: NoticeScope;
  text: string;
  tone: "info" | "error";
} | null = null;
export type SubmissionResult = {
  txHash: string;
  networkKey: string;
  kind: "submitting" | "accepted" | "ambiguous" | "rejected";
  message: string;
};
let result: SubmissionResult | null = null;
const observations = new Map<string, TransferObservation>();
const checking = new Set<string>();
let historyBusy = false;
let statusBusy = false;
let balanceBusy = false;

function invalidate() {
  generation += 1;
}
function say(scope: NoticeScope, text: string, tone: "info" | "error") {
  notice = text ? { scope, text, tone } : null;
  emit();
}
function clearNotice(scope?: NoticeScope) {
  if (!scope || notice?.scope === scope) notice = null;
}
function fee(): bigint | null {
  return config ? BigInt(config.fee.amountUakt) : null;
}
function amount(): bigint {
  return parseAmount(amountText, style);
}
function maxAmount(): bigint {
  if (!config || balance === null) return 0n;
  const available = balance - BigInt(config.fee.amountUakt);
  const ceiling = transferBounds(config.limits).max;
  const max = available < ceiling ? available : ceiling;
  return max > 0n && max >= BigInt(config.limits.minTransferUakt) ? max : 0n;
}
function renderStatus(value: DeveloperStatus) {
  status = value;
  statusError = "";
  emit();
}
function history() {
  return discovered &&
    discovered.networkKey === config?.network.networkKey &&
    discovered.sender === sender
    ? discovered
    : null;
}
function visible() {
  return visibleTransfers(
    mergeDiscovered(submissions, history()?.transfers ?? []),
    config?.network.networkKey,
    sender,
  );
}
function observation(saved: SavedSubmission | undefined) {
  return saved ? observations.get(transferKey(saved)) : undefined;
}
async function refreshReceipt(saved: SavedSubmission) {
  const key = transferKey(saved);
  if (checking.has(key)) return;
  checking.add(key);
  const previous = observations.get(key)?.receipt ?? null;
  try {
    if (config?.network.networkKey !== saved.networkKey) return;
    if (saved.version !== 2)
      throw new Error(
        "This transfer uses the previous bridge. Its saved transaction hash has been preserved.",
      );
    const lookup = submissionLookup(saved);
    const query =
      lookup.kind === "transfer"
        ? `id=${encodeURIComponent(lookup.id)}`
        : `tx=${lookup.hash}`;
    const receipt = parseReceipt(await api(`/api/receipt?${query}`));
    matchReceipt(receipt, saved.networkKey, lookup, saved);
    if (!fresh(receipt.checkedAt))
      throw new Error("The server returned a stale receipt");
    if (previous?.kind === "deposit" && receipt.kind !== "deposit")
      throw new Error(
        "Previously verified deposit is missing from the current chain index",
      );
    observations.set(key, { receipt, error: "" });
    if (
      receipt.kind === "deposit" &&
      saved.txHash !== null &&
      !saved.transferId
    ) {
      saveSubmission(localStorage, {
        ...saved,
        transferId: receipt.deposit.id,
      });
      submissions = loadSubmissions(localStorage);
    }
  } catch (error) {
    observations.set(key, {
      receipt: observations.get(key)?.receipt ?? previous,
      error: message(error),
    });
  } finally {
    checking.delete(key);
    emit();
  }
}
async function pollTransfers() {
  if (historyBusy) return;
  historyBusy = true;
  const items = visible().filter((saved) => {
    const entry = observation(saved);
    return (
      !transferStatus(saved, entry).settled ||
      !entry?.receipt ||
      serverNow() - Date.parse(entry.receipt.checkedAt) >= 30_000
    );
  });
  try {
    for (let i = 0; i < items.length; i += 3) {
      await Promise.all(items.slice(i, i + 3).map(refreshReceipt));
    }
  } finally {
    historyBusy = false;
    emit();
  }
}
let discovered: TransferHistory | null = null;
let discoveryBusy = false;
let discoveryError = "";
let lastDiscovery = 0;
async function discoverTransfers() {
  if (!config || !sender || discoveryBusy) return;
  discoveryBusy = true;
  emit();
  const networkKey = config.network.networkKey,
    address = sender;
  try {
    const found = parseHistory(
      await api(`/api/transfers?sender=${encodeURIComponent(address)}`),
      networkKey,
      address,
    );
    if (config?.network.networkKey !== networkKey || sender !== address) return;
    checkDiscovered(submissions, found.transfers);
    discovered = found;
    discoveryError = "";
    lastDiscovery = Date.now();
    void pollTransfers();
  } catch (error) {
    if (sender === address && config?.network.networkKey === networkKey)
      discoveryError = message(error);
  } finally {
    discoveryBusy = false;
    emit();
  }
}
async function updateBalance() {
  if (balanceBusy || !config || !sender) return;
  balanceBusy = true;
  const currentSender = sender,
    currentNetwork = config.network.networkKey;
  try {
    const next = await readBalance(config, currentSender);
    // Only the account and network decide a balance, so a read that finishes
    // after a form edit still counts.
    if (
      sender === currentSender &&
      config?.network.networkKey === currentNetwork
    )
      balance = next;
  } catch (error) {
    if (sender === currentSender) {
      balance = null;
      say("general", `Balance unavailable: ${message(error)}`, "error");
    }
  } finally {
    balanceBusy = false;
    emit();
  }
}
function adoptConfig(next: BridgeConfig) {
  const firstConfiguration = config === null;
  syncServerClock(next.checkedAt);
  if (
    config &&
    JSON.stringify([
      config.network,
      config.fee,
      config.limits,
      config.client.status,
    ]) !==
      JSON.stringify([next.network, next.fee, next.limits, next.client.status])
  ) {
    invalidate();
    if (config.network.networkKey !== next.network.networkKey) {
      akashWallet = null;
      signer = null;
      sender = null;
      balance = null;
      say(
        "general",
        "The network identity changed. Reconnect your Akash wallet before another transfer.",
        "error",
      );
    }
  }
  config = next;
  if (firstConfiguration) {
    const draft = takeDraft(next.network.networkKey);
    if (draft) {
      destination = { text: draft.recipient, source: "paste", wallet: null };
      amountText = draft.amountUakt
        ? formatAmount(draft.amountUakt, style.decimal)
        : "";
      notice = {
        scope: "general",
        text: "Unsigned draft restored. Reconnect your wallet and review the amount and destination.",
        tone: "info",
      };
    }
  }
  emit();
}
async function refreshNetwork() {
  if (statusBusy) return;
  statusBusy = true;
  const results = await Promise.allSettled([
    api("/api/config").then(parseConfig),
    api("/api/status").then(parseStatus),
  ]);
  const [configuration, network] = results;
  try {
    if (configuration.status === "fulfilled") {
      adoptConfig(configuration.value);
      if (notice?.text.startsWith("Transfers unavailable")) clearNotice();
    } else if (!config || !fresh(config.checkedAt))
      say(
        "general",
        `Transfers unavailable: ${message(configuration.reason)}`,
        "error",
      );
    if (network.status === "fulfilled") renderStatus(network.value);
    else {
      statusError = `Network check unavailable: ${message(network.reason)}`;
      emit();
    }
  } catch (error) {
    say("general", message(error), "error");
  } finally {
    statusBusy = false;
    void updateBalance();
    if (Date.now() - lastDiscovery >= 30_000) void discoverTransfers();
  }
}
function connecting() {
  return akashConnecting || solanaConnecting !== null;
}
async function connectAkash(wallet: AkashWalletSession) {
  if (!config || phase !== "idle" || connecting()) return;
  akashConnecting = true;
  const attempt = ++akashAttempt;
  invalidate();
  const epoch = generation;
  say("akash", `Approve the connection in ${wallet.name}.`, "info");
  try {
    await wallet.connect();
    const connectedSigner = await wallet.getSigner();
    const connectedAddress = await signerAddress(connectedSigner);
    if (generation !== epoch || attempt !== akashAttempt)
      throw new Error("Wallet changed during connection. Connect again.");
    signer = connectedSigner;
    sender = connectedAddress;
    akashWallet = wallet;
    akashPicker = false;
    balance = null;
    lastDiscovery = 0;
    clearNotice();
    void discoverTransfers();
    void pollTransfers();
  } catch (error) {
    if (attempt === akashAttempt) say("akash", message(error), "error");
  } finally {
    if (attempt === akashAttempt) {
      akashConnecting = false;
      emit();
      void updateBalance();
    }
  }
}
function disconnectAkash() {
  if (phase !== "idle") return;
  invalidate();
  const previous = akashWallet;
  akashWallet = null;
  void previous
    ?.disconnect()
    .catch((error: unknown) => say("akash", message(error), "error"));
  signer = null;
  sender = null;
  balance = null;
  amountText = "";
  retryOf = "";
  clearNotice();
  emit();
}
function solanaAddress(client: ConnectorClient): string | null {
  const wallet = client.getSnapshot().wallet;
  return wallet.status === "connected"
    ? wallet.session.selectedAccount.address
    : null;
}
async function connectSolana(client: ConnectorClient, id: WalletConnectorId) {
  if (phase !== "idle" || connecting()) return;
  const name = client
    .getSnapshot()
    .connectors.find((item) => item.id === id)?.name;
  if (!name) return;
  unwatchSolana?.();
  solana = null;
  solanaConnecting = name;
  invalidate();
  const epoch = generation;
  say(
    "solana",
    `Approve the connection in ${name}. No signing is requested.`,
    "info",
  );
  try {
    await client.connectWallet(id);
    const address = publicKey(solanaAddress(client), true);
    if (epoch !== generation)
      throw new Error("Wallet changed during connection. Connect again.");
    unwatchSolana?.();
    solana = { name, client, id };
    destination = { text: address, source: "wallet", wallet: name };
    unwatchSolana = client.subscribe(() => {
      if (solana?.client !== client || destination.source !== "wallet") return;
      let next: string | null = null;
      try {
        next = publicKey(solanaAddress(client), true);
      } catch {
        /* Disconnected or unusable account. */
      }
      if (next === destination.text) return;
      invalidate();
      destination = next
        ? { text: next, source: "wallet", wallet: name }
        : { text: "", source: null, wallet: null };
      if (!next) solana = null;
      say(
        "solana",
        next
          ? `${name} account changed. Check the destination before you confirm.`
          : `${name} disconnected.`,
        "info",
      );
    });
    retryOf = "";
    clearNotice();
  } catch (error) {
    say("solana", message(error), "error");
  } finally {
    solanaConnecting = null;
    emit();
  }
}
function disconnectSolana() {
  if (phase !== "idle") return;
  invalidate();
  const client = solana?.client;
  unwatchSolana?.();
  unwatchSolana = undefined;
  solana = null;
  destination = { text: "", source: null, wallet: null };
  clearNotice("solana");
  emit();
  void client
    ?.disconnectWallet()
    .catch((error: unknown) => say("solana", message(error), "error"));
}
function chooseAkashWallet() {
  if (phase !== "idle" || connecting()) return;
  akashPicker = true;
  emit();
}
function closeAkashPicker() {
  invalidate();
  akashAttempt += 1;
  akashConnecting = false;
  akashPicker = false;
  emit();
}
function akashAccountChanged(id: string, address: string | undefined) {
  if (akashWallet?.id !== id || sender === address) return;
  invalidate();
  akashWallet = null;
  signer = null;
  sender = null;
  balance = null;
  say(
    "akash",
    "Wallet account changed. Reconnect and review the transfer.",
    "info",
  );
}
function setDestination(value: string) {
  if (phase !== "idle") return;
  invalidate();
  destination = { text: value, source: "paste", wallet: null };
  clearNotice("solana");
  emit();
}
function setAmount(value: string) {
  amountText = value;
  if (phase === "idle") clearNotice("transfer");
  invalidate();
  emit();
}
function setMax() {
  if (maxAmount() > 0n) setAmount(formatAmount(maxAmount(), style.decimal));
}
function retry(txHash: string) {
  const saved = visible().find((item) => submissionId(item) === txHash);
  if (!saved || phase !== "idle") return;
  const entry = observation(saved);
  if (!transferStatus(saved, entry).retryable) return;
  // Solana voids every transfer to this destination, so offer only the amount.
  const refused =
    entry?.receipt?.kind === "deposit" &&
    entry.receipt.solana.kind === "voided" &&
    entry.receipt.solana.reason === "invalid_recipient";
  // A discovered record's address comes only from the RPC's unproven answer.
  // Only a transfer signed in this browser can supply the destination.
  const unsigned = saved.txHash === null;
  invalidate();
  solana = null;
  destination =
    refused || unsigned
      ? { text: "", source: null, wallet: null }
      : { text: saved.recipient, source: "retry", wallet: null };
  amountText = formatAmount(saved.amountUakt, style.decimal);
  retryOf = saved.transferId ?? shortenIdentifier(submissionId(saved));
  result = null;
  clearNotice();
  if (refused)
    say(
      "solana",
      "Solana can’t deliver AKT to the earlier address. Enter your Solana wallet address.",
      "info",
    );
  else if (unsigned)
    say(
      "solana",
      "This transfer wasn’t sent from this browser. Enter your Solana wallet address.",
      "info",
    );
  else emit();
}
function finishResult() {
  if (phase !== "idle") return;
  result = null;
  if (destination.source !== "wallet")
    destination = { text: "", source: null, wallet: null };
  invalidate();
  emit();
}
async function transfer() {
  const checked = checkDestination(destination.text);
  if (
    phase !== "idle" ||
    connecting() ||
    !secure ||
    !config ||
    !sender ||
    !signer ||
    checked.state !== "valid"
  )
    return;
  phase = "preparing";
  notice = null;
  result = null;
  emit();
  const requestGeneration = generation;
  const walletSource = destination.source === "wallet" ? solana : null;
  let client: ReturnType<typeof signingClient> | null = null;
  try {
    if (
      destination.source === "wallet" &&
      (!walletSource || solanaAddress(walletSource.client) !== checked.address)
    )
      throw new Error(
        "Your Solana wallet changed. Check the destination and try again.",
      );
    const next = parseConfig(await api("/api/config"));
    adoptConfig(next);
    if (clientPause(next.client)) throw new Error(clientPause(next.client));
    if (generation !== requestGeneration)
      throw new Error("Transfer settings changed. Review and submit again.");
    if (!next.limits.enabled) throw new Error("New deposits are paused");
    const recipient = parseRecipient(
      await api(
        `/api/recipient?address=${encodeURIComponent(checked.address)}`,
      ),
      checked.address,
    );
    if (recipient.reason === "not_a_wallet")
      throw new Error(
        "Solana can’t deliver AKT to this address. It belongs to a token, stake or program account, not a wallet. Enter your Solana wallet address.",
      );
    if (recipient.reason === "token_account_unusable")
      throw new Error(
        "This wallet’s AKT token account can’t receive AKT. Use another Solana wallet address.",
      );
    const value = amount();
    if (value < BigInt(next.limits.minTransferUakt))
      throw new Error("Amount is below the per-transfer minimum");
    if (value > transferBounds(next.limits).max)
      throw new Error("Amount exceeds the per-transfer limit");
    const currentSender = sender;
    const currentWallet = akashWallet;
    if (!currentWallet) throw new Error("Reconnect your Akash wallet");
    if (!currentSender) throw new Error("Reconnect your Akash wallet");
    const liveBalance = await readBalance(next, currentSender);
    if (value + BigInt(next.fee.amountUakt) > liveBalance)
      throw new Error("Insufficient AKT for this transfer and its fee");
    const liveSigner = await currentWallet.getSigner();
    if (
      generation !== requestGeneration ||
      (await signerAddress(liveSigner)) !== currentSender
    )
      throw new Error("Wallet or amount changed. Review and submit again.");
    const intent = Object.freeze({
      config: next,
      sender: currentSender,
      recipient: checked.address,
      amountUakt: value.toString(),
      generation: requestGeneration,
      expiresAt: Date.now() + 300_000,
      nonce: crypto.randomUUID(),
      origin: location.origin,
    });
    const currentClient = signingClient(next, liveSigner);
    client = currentClient;
    const outcome = await submitIntent(intent, {
      generation: () => generation,
      now: () => Date.now(),
      sign: (captured) => {
        phase = "signing";
        emit();
        return signDeposit(currentClient, liveSigner, captured);
      },
      save: (saved) => {
        saveSubmission(localStorage, saved);
        submissions = loadSubmissions(localStorage);
      },
      broadcast: async (bytes) => {
        const latestAddress = await signerAddress(liveSigner);
        if (
          generation !== intent.generation ||
          latestAddress !== intent.sender ||
          (walletSource &&
            solanaAddress(walletSource.client) !== intent.recipient) ||
          Date.now() > intent.expiresAt
        )
          throw new Error(
            "Wallet or approval changed before transmission; this saved hash may not have been sent",
          );
        return currentClient.broadcastTxSync(bytes);
      },
      stage: () => {},
      saved: (saved) => {
        phase = "submitting";
        // The signed intent is already saved. Clear the next form without
        // invalidating the captured intent before its one broadcast attempt.
        amountText = "";
        retryOf = "";
        result = {
          txHash: saved.txHash,
          networkKey: saved.networkKey,
          kind: "submitting",
          message: "",
        };
        emit();
      },
    });
    // Preserve an observed CheckTx rejection in memory even if the second
    // storage write failed. A later verified chain receipt still takes priority.
    const learned = submissions.find(
      (item) =>
        item.txHash === outcome.submission.txHash &&
        item.networkKey === outcome.submission.networkKey,
    );
    submissions = [
      {
        ...outcome.submission,
        ...(learned?.transferId ? { transferId: learned.transferId } : {}),
      },
      ...submissions.filter(
        (item) =>
          item.txHash !== outcome.submission.txHash ||
          item.networkKey !== outcome.submission.networkKey,
      ),
    ];
    result = {
      txHash: outcome.submission.txHash,
      networkKey: outcome.submission.networkKey,
      kind: outcome.kind,
      message: outcome.kind === "accepted" ? "" : outcome.message,
    };
    emit();
    void refreshReceipt(outcome.submission);
  } catch (error) {
    say("transfer", message(error), "error");
  } finally {
    client?.disconnect();
    phase = "idle";
    emit();
    void updateBalance();
  }
}
export type LookupResult =
  | { kind: "local"; id: string }
  | { kind: "remote"; link: string }
  | { kind: "none"; message: string };
// Accepts a ledger (sink record) ID or a transaction hash in any letter case.
async function lookup(query: string): Promise<LookupResult> {
  const value = query.trim();
  if (!value) return { kind: "none", message: "" };
  const local = visible().find(
    (item) => item.txHash === value.toUpperCase() || item.transferId === value,
  );
  if (local) return { kind: "local", id: submissionId(local) };
  const current = config;
  if (!current)
    return { kind: "none", message: "The page is still loading. Try again." };
  let parsed: ReturnType<typeof parseLookup>;
  try {
    parsed = parseLookup(value);
  } catch {
    return {
      kind: "none",
      message: "Enter a ledger ID or a 64-character transaction hash.",
    };
  }
  const missing = "No transfer found with that ID. Check it and try again.";
  let receipt: BridgeReceipt;
  try {
    receipt = parseReceipt(
      await api(
        `/api/receipt?${parsed.kind === "transaction" ? `tx=${parsed.hash}` : `id=${encodeURIComponent(parsed.id)}`}`,
      ),
    );
    matchReceipt(receipt, current.network.networkKey, parsed);
  } catch (error) {
    return {
      kind: "none",
      message: /no sink record|not found/i.test(message(error))
        ? missing
        : `Couldn’t check that transfer: ${message(error)}`,
    };
  }
  if (receipt.kind === "unknown") return { kind: "none", message: missing };
  return {
    kind: "remote",
    link:
      parsed.kind === "transaction"
        ? transactionLink(parsed.hash, current.network.networkKey)
        : recordLink(parsed.id, current.network.networkKey),
  };
}
function onStorage(event: StorageEvent) {
  if (event.key !== STORAGE_KEY && event.key !== LEGACY_STORAGE_KEY) return;
  try {
    submissions = loadSubmissions(localStorage);
    historyError = "";
    void pollTransfers();
  } catch (error) {
    historyError = message(error);
  }
  emit();
}
function start() {
  try {
    submissions = loadSubmissions(localStorage);
  } catch (error) {
    historyError = message(error);
  }
  emit();
  void refreshNetwork().then(() => void pollTransfers());
  window.addEventListener("storage", onStorage);
  const networkTimer = setInterval(() => {
    void refreshNetwork();
  }, 15_000);
  const receiptTimer = setInterval(() => {
    void pollTransfers();
  }, 5_000);
  return () => {
    invalidate();
    akashAttempt += 1;
    unwatchSolana?.();
    unwatchSolana = undefined;
    clearInterval(networkTimer);
    clearInterval(receiptTimer);
    window.removeEventListener("storage", onStorage);
  };
}

// One controller owns asynchronous wallet operations. React observes immutable
// snapshots, so an amount/account change still invalidates an in-flight intent.
let amountText = "";
let status: DeveloperStatus | null = null;
let statusError = "";
const listeners = new Set<() => void>();
function blocker(
  value: bigint | null,
  amountError: string,
  over: boolean,
  limit: boolean,
  minimum: bigint | null,
) {
  const checked = checkDestination(destination.text);
  if (!secure) return "Open the secure HTTPS page to connect wallets.";
  if (!config) return "Loading network settings…";
  if (!config.limits.enabled) return "New deposits are paused.";
  if (clientPause(config.client)) return "New transfers are paused.";
  if (historyError)
    return "Saved transfers can’t be read. Record your transaction hashes before clearing them.";
  if (!sender) return "Connect your Akash wallet to continue.";
  if (checked.state === "empty")
    return "Connect your Solana wallet or paste an address.";
  if (checked.state !== "valid") return "Fix the Solana address to continue.";
  if (!amountText.trim()) return "Enter how much AKT to send.";
  if (amountError) return "Fix the amount to continue.";
  if (value === null) return "Enter an amount greater than 0.";
  if (minimum !== null)
    return `Raise the amount to at least ${displayAmount(minimum)} AKT.`;
  if (balance === null) return "Loading your your Akash wallet balance…";
  if (over) return "Lower the amount so your balance covers the network fee.";
  if (limit) return "Lower the amount to the per-transfer limit.";
  return "";
}
function readSnapshot() {
  const checkedAmount = checkAmount(amountText, style);
  const value = checkedAmount.state === "valid" ? checkedAmount.amount : null;
  const amountError =
    checkedAmount.state === "invalid" ? checkedAmount.message : "";
  const networkFee = fee();
  const over =
    value !== null &&
    balance !== null &&
    networkFee !== null &&
    value + networkFee > balance;
  const limit =
    value !== null &&
    config !== null &&
    value > transferBounds(config.limits).max;
  const below =
    value !== null &&
    config !== null &&
    value < BigInt(config.limits.minTransferUakt);
  const reason = blocker(
    value,
    amountError,
    over,
    limit,
    below && config ? BigInt(config.limits.minTransferUakt) : null,
  );
  const items = visible().map((saved) => ({
    ...saved,
    status: transferStatus(saved, observation(saved)),
  }));
  return {
    config,
    secure,
    sender,
    balance,
    fee: networkFee,
    akashConnecting,
    akashPicker,
    akashWallet: akashWallet?.name ?? null,
    solanaConnecting,
    solanaWallet: solana?.name ?? null,
    destination: { ...destination, check: checkDestination(destination.text) },
    retryOf,
    busy: phase !== "idle",
    signing: phase === "preparing" || phase === "signing",
    phase,
    amountText,
    decimalMark: style.decimal,
    amount: value,
    amountError,
    over,
    maxAmount: maxAmount(),
    notice,
    result,
    historyError,
    legacyHistoryCount: submissions.filter((item) => item.version === 1).length,
    historyTruncated: history()?.truncated ?? false,
    discoveryError,
    discoveryBusy,
    status,
    statusError,
    submissions: items,
    canConnect: secure && Boolean(config) && phase === "idle" && !connecting(),
    blocker: reason,
    canReview:
      !reason &&
      Boolean(config && fresh(config.checkedAt)) &&
      phase === "idle" &&
      !connecting(),
  };
}
let snapshot = readSnapshot();
function emit() {
  snapshot = readSnapshot();
  if (config)
    saveDraft(phase === "submitting" ? null : draftFromState(snapshot));
  listeners.forEach((listener) => listener());
}
export const bridge = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: () => snapshot,
  start,
  connectAkash,
  chooseAkashWallet,
  closeAkashPicker,
  akashAccountChanged,
  disconnectAkash,
  connectSolana,
  disconnectSolana,
  setDestination,
  setAmount,
  setMax,
  retry,
  transfer,
  finishResult,
  lookup,
};
export type BridgeState = ReturnType<typeof bridge.getSnapshot>;
export type TransferItem = BridgeState["submissions"][number];
