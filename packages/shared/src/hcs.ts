// HCS message schemas. One JSON per message, v:1. Change only with a version bump.
import { z } from "zod";

export const PayerLabel = z.enum(["outside", "arranged", "own-test"]);
export type PayerLabel = z.infer<typeof PayerLabel>;

export const Asset = z.string(); // "HBAR" or an HTS token id like "0.0.429274"

/** Ledger topic: every money movement, each with a Hedera transaction id. */
export const LedgerLine = z.object({
  v: z.literal(1),
  type: z.enum(["REV", "COST", "REFUND", "LOSS"]),
  txId: z.string(), // 0.0.x@seconds.nanos
  counterparty: z.string(), // Hedera account id
  amount: z.string(), // integer string in smallest unit (tinybar / token base units)
  asset: Asset,
  orderId: z.string(),
  label: PayerLabel,
  ts: z.string(), // ISO-8601
});
export type LedgerLine = z.infer<typeof LedgerLine>;

export const Candidate = z.object({
  ens: z.string(),
  price: z.string(),
  asset: Asset,
  score: z.number(),
  success: z.number().optional(),
  latencyMs: z.number().optional(),
});
export type Candidate = z.infer<typeof Candidate>;

/** Decision topic: why the agent did what it did. */
export const Decision = z.object({
  v: z.literal(1),
  type: z.enum(["ROUTE", "PRICE", "PRUNE", "REFUSE", "SWAP"]),
  orderId: z.string(),
  candidates: z.array(Candidate),
  chosen: z.string().nullable(),
  reason: z.string(),
  ts: z.string(),
});
export type Decision = z.infer<typeof Decision>;
