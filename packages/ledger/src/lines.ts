// Builders for ledger and decision messages. Every message is validated against the v:1 schema.
import { Decision, LedgerLine, PayerLabel, txIdToMirror } from "@ix/shared";

export type LineType = LedgerLine["type"];

export interface MoneyMove {
  txId: string;
  counterparty: string;
  amount: string | bigint | number;
  asset: string;
  orderId: string;
  ts?: string | Date;
}

const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;

/** Normalises an asset id: HBAR in any x402 spelling becomes "HBAR". */
export function normAsset(asset: string): string {
  return asset === "0.0.0" || asset.toUpperCase() === "HBAR" ? "HBAR" : asset;
}

export function buildLine(type: LineType, m: MoneyMove, label: PayerLabel): LedgerLine {
  const amount = BigInt(m.amount);
  if (amount <= 0n) throw new Error(`${type} amount must be positive, got ${m.amount}`);
  if (!ACCOUNT_ID.test(m.counterparty)) throw new Error(`counterparty must be a Hedera account id, got ${m.counterparty}`);
  txIdToMirror(m.txId); // throws on a malformed id
  const ts = m.ts instanceof Date ? m.ts.toISOString() : (m.ts ?? new Date().toISOString());
  return LedgerLine.parse({
    v: 1,
    type,
    txId: m.txId,
    counterparty: m.counterparty,
    amount: amount.toString(),
    asset: normAsset(m.asset),
    orderId: m.orderId,
    label: PayerLabel.parse(label),
    ts,
  });
}

/** A buyer paid us. The label decides whether it counts as revenue (own-test never does). */
export const revenueLine = (m: MoneyMove, label: PayerLabel) => buildLine("REV", m, label);
/** We paid an upstream seller for an order. Upstream sellers are labelled outside. */
export const costLine = (m: MoneyMove) => buildLine("COST", m, "outside");
/** We sent a buyer their money back. Carries the buyer's label. */
export const refundLine = (m: MoneyMove, label: PayerLabel) => buildLine("REFUND", m, label);
/** We paid upstream but could not charge the buyer. Supersedes a COST line with the same txId. */
export const lossLine = (m: MoneyMove) => buildLine("LOSS", m, "outside");

export type DecisionInput = Omit<Decision, "v" | "ts"> & { ts?: string };

export function buildDecision(d: DecisionInput): Decision {
  return Decision.parse({ v: 1, ...d, ts: d.ts ?? new Date().toISOString() });
}

export const MAX_MESSAGE_BYTES = 1024;
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/**
 * One HCS message, never chunked. A decision with too many candidates keeps the chosen one
 * and the best-scored rest; a long reason is shortened last.
 */
export function encodeMessage(msg: LedgerLine | Decision): string {
  if (size(msg) <= MAX_MESSAGE_BYTES) return JSON.stringify(msg);
  if (!("candidates" in msg)) throw new Error(`ledger line is ${size(msg)} bytes, above ${MAX_MESSAGE_BYTES}`);
  const ranked = [...msg.candidates].sort(
    (a, b) => Number(b.ens === msg.chosen) - Number(a.ens === msg.chosen) || b.score - a.score,
  );
  const d: Decision = { ...msg, candidates: ranked };
  while (size(d) > MAX_MESSAGE_BYTES && d.candidates.length > 1) d.candidates = d.candidates.slice(0, -1);
  while (size(d) > MAX_MESSAGE_BYTES && d.reason.length > 16) d.reason = `${d.reason.slice(0, Math.floor(d.reason.length * 0.8))}…`;
  if (size(d) > MAX_MESSAGE_BYTES) throw new Error(`decision is ${size(d)} bytes, above ${MAX_MESSAGE_BYTES}`);
  return JSON.stringify(d);
}
