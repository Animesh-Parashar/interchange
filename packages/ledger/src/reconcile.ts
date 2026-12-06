// Rebuilds the books from the mirror node: every HCS ledger line is matched to the on-chain
// transfer with the same transaction id, and every on-chain movement is accounted for.
//
// x402 payments are submitted by the facilitator, so their transaction ids start with the
// facilitator's account, not ours or the buyer's. Matching is by transaction id and by the
// transfers inside it, never by who paid the fee.
import { LedgerLine, hashscanTx, txIdPayer, txIdToMirror, type PayerLabel } from "@ix/shared";
import { decodeMessage, type MirrorTx, type TopicMessage } from "./mirror.ts";

export const USDC_TESTNET = "0.0.429274";

/** Decimals for display. Other assets are shown in base units. */
export const DECIMALS: Record<string, number> = { HBAR: 8, [USDC_TESTNET]: 6 };

export type LineStatus = "matched" | "pending" | "missing" | "failed" | "amount-mismatch" | "counterparty-mismatch" | "duplicate";

export interface ReconciledLine {
  line: LedgerLine;
  status: LineStatus;
  detail?: string;
  /** On-chain consensus timestamp of the money transfer, when found. */
  consensusTimestamp?: string;
  hashscan: string;
  hcs: { sequenceNumber: number; consensusTimestamp: string; hashscan: string };
  /** Set when the configured payer lists corrected an `outside` label written on HCS. */
  hcsLabel?: PayerLabel;
}

export interface OnChainTx {
  txId: string; // mirror form
  consensusTimestamp: string;
  name: string;
  result: string;
  /** Account that submitted and paid for the transaction. */
  payer: string;
  /** Network fee in tinybar, charged to the payer. */
  fee: bigint;
  /** Our movement per asset, net of the network fee when we paid it. */
  ours: Record<string, bigint>;
  /** Everyone else's movement per asset, net of the fee for the payer; network fee collectors excluded. */
  others: Record<string, Record<string, bigint>>;
  entityId?: string | null;
}

export interface OtherTx {
  kind: string;
  txId: string;
  consensusTimestamp: string;
  hashscan: string;
  fee: string;
  movements: Record<string, string>;
  counterparty?: string;
  note?: string;
}

export interface Mismatch {
  kind: "unrecorded" | LineStatus;
  txId: string;
  detail: string;
  hashscan: string;
}

export type Money = Record<string, { amount: string; value: string }>;

export interface Books {
  account: string;
  topic: string;
  asOf: string;
  summary: {
    revenueOutside: Money;
    revenueArranged: Money;
    ownTestVolume: Money;
    costs: Money;
    losses: Money;
    refunds: Money;
    fees: Money;
    /** Fees on trades, on HCS messages, and on setup and other non-trade transactions. */
    feeBreakdown: { trades: Money; hcsMessages: Money; setupAndOther: Money };
    net: Money;
    outsideCounterparties: number;
    upstreamSellersPaid: number;
    lines: number;
    matched: number;
    pending: number;
    mismatches: number;
  };
  counterparties: { outside: string[]; upstreamSellers: string[] };
  lines: ReconciledLine[];
  mismatches: Mismatch[];
  other: OtherTx[];
  hcsMessages: { count: number; fees: Money };
  invalidMessages: number;
}

export interface ReconcileInput {
  account: string;
  topic: string;
  transactions: MirrorTx[];
  messages: TopicMessage[];
  network?: "testnet" | "mainnet";
  now?: Date;
  /** Lines younger than this with no transfer yet are pending, not missing. Default 3 min. */
  pendingMs?: number;
  /**
   * Current payer labels (OWN_TEST_ACCOUNTS / ARRANGED_ACCOUNTS). A REV or REFUND line written as `outside` whose
   * payer is now listed as own-test or arranged is counted under that label. Corrections never move money into outside.
   */
  relabel?: (payer: string) => PayerLabel;
}

/** System accounts (nodes, fee collection, staking rewards): their credits are network fees, not counterparties. 0.0.2 is the treasury. */
export function isFeeAccount(account: string): boolean {
  const m = /^0\.0\.(\d+)$/.exec(account);
  if (!m) return false;
  const n = Number(m[1]);
  return n >= 3 && n <= 1000;
}

const add = (rec: Record<string, bigint>, k: string, v: bigint) => {
  rec[k] = (rec[k] ?? 0n) + v;
};

/** Groups mirror rows (parent and child records) by transaction id. */
export function onChain(account: string, rows: MirrorTx[]): Map<string, OnChainTx> {
  const out = new Map<string, OnChainTx>();
  for (const row of rows) {
    const id = row.transaction_id;
    let tx = out.get(id);
    if (!tx) {
      tx = { txId: id, consensusTimestamp: row.consensus_timestamp, name: row.name, result: row.result, payer: txIdPayer(id), fee: 0n, ours: {}, others: {}, entityId: row.entity_id };
      out.set(id, tx);
    }
    if ((row.nonce ?? 0) === 0) {
      tx.consensusTimestamp = row.consensus_timestamp;
      tx.name = row.name;
      tx.result = row.result;
      tx.entityId = row.entity_id;
    }
    tx.fee += BigInt(row.charged_tx_fee ?? 0);
    const moves: [string, string, bigint][] = [
      ...(row.transfers ?? []).map((t) => ["HBAR", t.account, BigInt(t.amount)] as [string, string, bigint]),
      ...(row.token_transfers ?? []).map((t) => [t.token_id, t.account, BigInt(t.amount)] as [string, string, bigint]),
    ];
    for (const [asset, acct, amount] of moves) {
      if (acct === account) add(tx.ours, asset, amount);
      else if (!isFeeAccount(acct)) add((tx.others[acct] ??= {}), asset, amount);
    }
  }
  // Take the network fee out so movements are the value transferred.
  for (const tx of out.values()) {
    if (tx.fee === 0n) continue;
    if (tx.payer === account) add(tx.ours, "HBAR", tx.fee);
    else if (tx.others[tx.payer]) add(tx.others[tx.payer]!, "HBAR", tx.fee);
  }
  for (const tx of out.values()) {
    for (const [k, v] of Object.entries(tx.ours)) if (v === 0n) delete tx.ours[k];
    for (const [acct, rec] of Object.entries(tx.others)) {
      for (const [k, v] of Object.entries(rec)) if (v === 0n) delete rec[k];
      if (Object.keys(rec).length === 0) delete tx.others[acct];
    }
  }
  return out;
}

export function formatAmount(asset: string, amount: bigint): string {
  const d = DECIMALS[asset];
  if (d === undefined) return amount.toString();
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const s = abs.toString().padStart(d + 1, "0");
  const frac = s.slice(-d).replace(/0+$/, "");
  return `${neg ? "-" : ""}${s.slice(0, -d)}${frac ? `.${frac}` : ""}`;
}

function money(rec: Record<string, bigint>, assets: string[] = []): Money {
  const out: Money = {};
  for (const a of new Set([...assets, ...Object.keys(rec)])) {
    const v = rec[a] ?? 0n;
    out[a] = { amount: v.toString(), value: formatAmount(a, v) };
  }
  return out;
}

const tsToDate = (ts: string) => new Date(Number(ts.split(".")[0]) * 1000);

/** Parses ledger topic messages into lines; invalid or chunked messages are counted and skipped. */
export function parseLedgerMessages(messages: TopicMessage[]) {
  const lines: { line: LedgerLine; seq: number; ts: string }[] = [];
  let invalid = 0;
  for (const m of messages) {
    if ((m.chunk_info?.total ?? 1) > 1) {
      invalid++;
      continue;
    }
    try {
      const r = LedgerLine.safeParse(JSON.parse(decodeMessage(m)));
      if (r.success) lines.push({ line: r.data, seq: m.sequence_number, ts: m.consensus_timestamp });
      else invalid++;
    } catch {
      invalid++;
    }
  }
  return { lines, invalid };
}

function checkLine(line: LedgerLine, tx: OnChainTx): { status: LineStatus; detail?: string } {
  if (tx.result !== "SUCCESS") return { status: "failed", detail: `transaction result ${tx.result}` };
  const amount = BigInt(line.amount);
  const sign = line.type === "REV" ? 1n : -1n;
  const ours = tx.ours[line.asset] ?? 0n;
  if (ours !== sign * amount) {
    return { status: "amount-mismatch", detail: `expected ${sign * amount} ${line.asset} on our account, found ${ours}` };
  }
  const theirs = tx.others[line.counterparty]?.[line.asset] ?? 0n;
  if (theirs !== -sign * amount) {
    const who = Object.entries(tx.others)
      .filter(([, r]) => (r[line.asset] ?? 0n) === -sign * amount)
      .map(([a]) => a);
    return {
      status: "counterparty-mismatch",
      detail: `expected ${line.counterparty} to move ${-sign * amount}, found ${theirs}${who.length ? `; moved by ${who.join(", ")}` : ""}`,
    };
  }
  return { status: "matched" };
}

/** Why an on-chain transaction with no ledger line is not a trade, or null if it should have had one. */
export function classifyUnrecorded(account: string, tx: OnChainTx): { kind: string; counterparty?: string; note?: string } | null {
  if (tx.result !== "SUCCESS") return { kind: "failed" };
  if (tx.name === "CONSENSUSSUBMITMESSAGE") return { kind: "hcs-message" };
  // A contract call we sent that took HBAR and gave back a token: a swap, neither revenue nor cost.
  const tokensIn = Object.entries(tx.ours).filter(([a, v]) => a !== "HBAR" && v > 0n);
  if (tx.name === "CONTRACTCALL" && tx.payer === account && (tx.ours.HBAR ?? 0n) < 0n && tokensIn.length) {
    const got = tokensIn.map(([a, v]) => `${formatAmount(a, v)} ${a === USDC_TESTNET ? "USDC" : a}`).join(", ");
    return { kind: "swap", note: `swap: ${formatAmount("HBAR", -tx.ours.HBAR!)} HBAR for ${got}; not revenue or cost` };
  }
  if (tx.name !== "CRYPTOTRANSFER") return { kind: tx.name.toLowerCase() };
  const moved = Object.values(tx.ours).some((v) => v !== 0n);
  if (!moved) return { kind: "no-movement" };
  const counterparties = Object.keys(tx.others);
  const counterparty = counterparties.length === 1 ? counterparties[0] : undefined;
  const outgoing = Object.values(tx.ours).some((v) => v < 0n);
  // Paying a node for a query (a transaction record or receipt): tiny HBAR to system accounts only.
  // Node accounts are already left out of `others`, so a query payment may show no counterparty at all.
  const systemOnly = counterparties.every((a) => Number(a.split(".")[2]) < 1000);
  const onlyHbarOut = Object.entries(tx.ours).every(([a, v]) => (a === "HBAR" ? v <= 0n && -v < 100_000_000n : v === 0n));
  if (tx.payer === account && outgoing && systemOnly && onlyHbarOut) {
    return { kind: "query-fee", counterparty, note: "node query payment; network fee, not a trade" };
  }
  // A payment a third party submitted (an x402 facilitator) or one we sent is a trade and needs a line.
  if (outgoing || tx.payer === account) return null;
  if (counterparty && tx.payer !== counterparty) return null;
  if (!counterparty && !counterparties.includes(tx.payer)) return null;
  return { kind: "transfer-in", counterparty };
}

export function reconcile(input: ReconcileInput): Books {
  const { account, topic } = input;
  const network = input.network ?? "testnet";
  const now = input.now ?? new Date();
  const pendingMs = input.pendingMs ?? 180_000;
  const txs = onChain(account, input.transactions);
  const { lines: parsed, invalid } = parseLedgerMessages(input.messages);

  const seen = new Set<string>();
  const lines: ReconciledLine[] = [];
  const recordedTx = new Set<string>();
  for (const { line, seq, ts } of parsed) {
    const hcs = { sequenceNumber: seq, consensusTimestamp: ts, hashscan: hashscanTx(ts, network) };
    let mirrorId: string;
    try {
      mirrorId = txIdToMirror(line.txId);
    } catch {
      lines.push({ line, status: "missing", detail: "malformed transaction id", hashscan: hashscanTx(line.txId, network), hcs });
      continue;
    }
    const key = `${line.type}:${mirrorId}`;
    if (seen.has(key)) {
      lines.push({ line, status: "duplicate", detail: "same line already on the topic", hashscan: hashscanTx(line.txId, network), hcs });
      continue;
    }
    seen.add(key);
    recordedTx.add(mirrorId);
    const tx = txs.get(mirrorId);
    if (!tx) {
      const young = now.getTime() - tsToDate(ts).getTime() < pendingMs;
      lines.push({
        line,
        status: young ? "pending" : "missing",
        detail: young ? "not on the mirror node yet" : "no transaction with this id touches our account",
        hashscan: hashscanTx(line.txId, network),
        hcs,
      });
      continue;
    }
    lines.push({ line, ...checkLine(line, tx), consensusTimestamp: tx.consensusTimestamp, hashscan: hashscanTx(tx.consensusTimestamp, network), hcs });
  }

  const mismatches: Mismatch[] = lines
    .filter((l) => l.status !== "matched" && l.status !== "pending")
    .map((l) => ({ kind: l.status, txId: l.line.txId, detail: `${l.line.type} line #${l.hcs.sequenceNumber}: ${l.detail ?? l.status}`, hashscan: l.hashscan }));

  const other: OtherTx[] = [];
  const hcsFees: Record<string, bigint> = {};
  let hcsCount = 0;
  const fees: Record<string, bigint> = {};
  const tradeFees: Record<string, bigint> = {};
  const otherFees: Record<string, bigint> = {};
  for (const tx of txs.values()) {
    const ourFee = tx.payer === account ? tx.fee : 0n;
    add(fees, "HBAR", ourFee);
    if (recordedTx.has(tx.txId)) {
      add(tradeFees, "HBAR", ourFee);
      continue;
    }
    const c = classifyUnrecorded(account, tx);
    const link = hashscanTx(tx.consensusTimestamp, network);
    if (c && c.kind !== "hcs-message") add(otherFees, "HBAR", ourFee);
    if (!c) {
      add(tradeFees, "HBAR", ourFee);
      const moves = Object.entries(tx.ours).map(([a, v]) => `${v} ${a}`).join(", ");
      mismatches.push({ kind: "unrecorded", txId: tx.txId, detail: `on-chain ${tx.name} (${moves}) has no ledger line`, hashscan: link });
      continue;
    }
    if (c.kind === "hcs-message") {
      hcsCount++;
      if (tx.payer === account) add(hcsFees, "HBAR", tx.fee);
      continue;
    }
    other.push({
      kind: c.kind,
      txId: tx.txId,
      consensusTimestamp: tx.consensusTimestamp,
      hashscan: link,
      fee: tx.payer === account ? tx.fee.toString() : "0",
      movements: Object.fromEntries(Object.entries(tx.ours).map(([a, v]) => [a, v.toString()])),
      ...(c.counterparty ? { counterparty: c.counterparty } : tx.entityId ? { counterparty: tx.entityId } : {}),
      ...(c.note ? { note: c.note } : {}),
    });
  }

  if (input.relabel) {
    for (const l of lines) {
      if ((l.line.type !== "REV" && l.line.type !== "REFUND") || l.line.label !== "outside") continue;
      const now = input.relabel(l.line.counterparty);
      if (now === "outside") continue;
      l.hcsLabel = l.line.label;
      l.line = { ...l.line, label: now };
    }
  }

  // Totals from lines confirmed on chain. A LOSS supersedes the COST line for the same transfer.
  const matched = lines.filter((l) => l.status === "matched");
  const lossTx = new Set(matched.filter((l) => l.line.type === "LOSS").map((l) => txIdToMirror(l.line.txId)));
  const t = { outside: {}, arranged: {}, own: {}, costs: {}, losses: {}, refunds: {} } as Record<string, Record<string, bigint>>;
  const outside = new Set<string>();
  const sellers = new Set<string>();
  for (const { line } of matched) {
    const v = BigInt(line.amount);
    switch (line.type) {
      case "REV": {
        const bucket: Record<PayerLabel, string> = { outside: "outside", arranged: "arranged", "own-test": "own" };
        add(t[bucket[line.label]]!, line.asset, v);
        if (line.label === "outside") outside.add(line.counterparty);
        break;
      }
      case "COST":
        sellers.add(line.counterparty);
        if (!lossTx.has(txIdToMirror(line.txId))) add(t.costs!, line.asset, v);
        break;
      case "LOSS":
        sellers.add(line.counterparty);
        add(t.losses!, line.asset, v);
        break;
      case "REFUND":
        add(t.refunds!, line.asset, v);
        break;
    }
  }
  const net: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(t.outside!)) add(net, k, v);
  for (const [k, v] of Object.entries(t.arranged!)) add(net, k, v);
  for (const bucket of [t.costs!, t.losses!, t.refunds!, fees]) for (const [k, v] of Object.entries(bucket)) add(net, k, -v);

  const assets = ["HBAR", USDC_TESTNET];
  return {
    account,
    topic,
    asOf: now.toISOString(),
    summary: {
      revenueOutside: money(t.outside!, assets),
      revenueArranged: money(t.arranged!, assets),
      ownTestVolume: money(t.own!, assets),
      costs: money(t.costs!, assets),
      losses: money(t.losses!, assets),
      refunds: money(t.refunds!, assets),
      fees: money(fees, ["HBAR"]),
      feeBreakdown: {
        trades: money(tradeFees, ["HBAR"]),
        hcsMessages: money(hcsFees, ["HBAR"]),
        setupAndOther: money(otherFees, ["HBAR"]),
      },
      net: money(net, assets),
      outsideCounterparties: outside.size,
      upstreamSellersPaid: sellers.size,
      lines: lines.length,
      matched: matched.length,
      pending: lines.filter((l) => l.status === "pending").length,
      mismatches: mismatches.length,
    },
    counterparties: { outside: [...outside].sort(), upstreamSellers: [...sellers].sort() },
    lines,
    mismatches,
    other,
    hcsMessages: { count: hcsCount, fees: money(hcsFees, ["HBAR"]) },
    invalidMessages: invalid,
  };
}

export interface LedgerViewLine {
  seq: number;
  type: LedgerLine["type"];
  label: PayerLabel;
  /** The label written on HCS, when the payer lists corrected it. */
  hcsLabel?: PayerLabel;
  counts: boolean;
  orderId: string;
  counterparty: string;
  amount: string;
  value: string;
  asset: string;
  txId: string;
  ts: string;
  status: LineStatus;
  detail?: string;
  hashscan: string;
  hcsMessage: string;
}

export type LedgerView = Omit<Books, "lines"> & { notes: string[]; lines: LedgerViewLine[] };

/** The books as served by GET /ledger: flat lines, each with HashScan links for the transfer and the HCS message. */
export function ledgerView(b: Books): LedgerView {
  return {
    ...b,
    notes: [
      "Totals count only lines whose transfer was found on chain with the same amount and counterparty.",
      "Own-test payments are shown as volume and never counted as revenue. A LOSS replaces the COST of the same transfer.",
      "Fees are network fees paid by the router's account (x402 transfers are paid by the facilitator). Net = revenue (outside + arranged) - costs - losses - refunds - fees, per asset.",
      "'other' lists on-chain transactions that are not trades: account setup, topics, token association, swaps and transfers in.",
      "Labels follow the current payer lists: a line written as outside whose payer is listed as own-test or arranged is counted under that label and shows hcsLabel. Nothing is ever relabelled into outside.",
    ],
    lines: b.lines.map((l) => ({
      seq: l.hcs.sequenceNumber,
      type: l.line.type,
      label: l.line.label,
      ...(l.hcsLabel ? { hcsLabel: l.hcsLabel } : {}),
      counts: l.status === "matched" && !(l.line.type === "REV" && l.line.label === "own-test"),
      orderId: l.line.orderId,
      counterparty: l.line.counterparty,
      amount: l.line.amount,
      value: formatAmount(l.line.asset, BigInt(l.line.amount)),
      asset: l.line.asset,
      txId: l.line.txId,
      ts: l.line.ts,
      status: l.status,
      ...(l.detail && l.status !== "matched" ? { detail: l.detail } : {}),
      hashscan: l.hashscan,
      hcsMessage: l.hcs.hashscan,
    })),
  };
}
