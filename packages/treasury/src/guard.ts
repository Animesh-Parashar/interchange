// Code-side limits on the model's choice: per-swap and daily caps, the HBAR reserve, oracle and
// bought-price agreement, the pool-gap limit and the minimum output from a fresh pool quote.
import { minUsdcOut } from "@ix/router";
import type { ModelDecision } from "./decide.ts";
import type { Policy } from "./policy.ts";

export const TINYBAR = 100_000_000n;
export const hbarToTinybar = (hbar: number) => BigInt(Math.round(hbar * 1e8));
export const tinybarToHbar = (t: bigint) => Number(t) / 1e8;

/** SWAP here means "may be proposed": every swap still waits for a human approval. */
export type Sized = { action: "HOLD"; reason: string; notes: string[] } | { action: "SWAP"; amountIn: bigint; notes: string[] };

export interface SizeInput {
  decision: ModelDecision;
  policy: Policy;
  /** tinybar */
  hbarBalance: bigint;
  /** tinybar already swapped today */
  swappedToday: bigint;
  oraclePrice: number | null;
  signalPrice: number | null;
}

const bps = (a: number, b: number) => Math.round((Math.abs(a - b) / b) * 10_000);

/** Applies the caps to the model's size. A size over a cap is cut to the cap; anything unsafe becomes HOLD. */
export function sizeSwap(i: SizeInput): Sized {
  const notes: string[] = [];
  const hold = (reason: string): Sized => ({ action: "HOLD", reason, notes });
  if (i.decision.action === "HOLD") return hold(`model: ${i.decision.reason}`);

  let amount = hbarToTinybar(i.decision.hbarIn);
  const cap = hbarToTinybar(i.policy.maxSwapHbar);
  if (amount > cap) {
    notes.push(`cut from ${i.decision.hbarIn} to the ${i.policy.maxSwapHbar} HBAR per-swap cap`);
    amount = cap;
  }
  const left = hbarToTinybar(i.policy.dailyHbar) - i.swappedToday;
  if (left <= 0n) return hold(`daily cap of ${i.policy.dailyHbar} HBAR reached`);
  if (amount > left) {
    notes.push(`cut to ${tinybarToHbar(left)} HBAR left under the daily cap`);
    amount = left;
  }
  if (amount <= 0n) return hold("nothing to swap after caps");
  const spendable = i.hbarBalance - hbarToTinybar(i.policy.hbarReserve);
  if (amount > spendable) return hold(`swap of ${tinybarToHbar(amount)} HBAR would dip into the ${i.policy.hbarReserve} HBAR reserve`);
  if (!i.oraclePrice) return hold("no Chainlink HBAR/USD price to check the pool against");
  if (i.signalPrice && bps(i.signalPrice, i.oraclePrice) > i.policy.maxSignalGapBps) {
    return hold(`bought price ${i.signalPrice} is ${bps(i.signalPrice, i.oraclePrice)} bps from Chainlink ${i.oraclePrice}`);
  }
  return { action: "SWAP", amountIn: amount, notes };
}

export interface MinOut {
  ok: boolean;
  /** USDC units the swap must return or revert: the fresh pool quote less slippage. */
  minOut: bigint;
  /** The pool quote itself: the expected output. */
  poolOut: bigint;
  /** Oracle-implied output with no slippage. */
  implied: bigint;
  /** Pool quote vs oracle-implied, negative when the pool pays less. */
  gapBps: number;
  /** Our minimum vs oracle-implied, in bps under it (what Naysayer's slippage check sees). */
  minUnderOracleBps: number;
  reason?: string;
}

/**
 * Minimum output from the fresh simulated pool quote less slippage, so a swap that is approved can fill.
 * Refused when the pool pays more than `maxPoolGapBps` under the oracle.
 */
export function minOutFor(o: { amountIn: bigint; oraclePrice: number; poolOut: bigint; slippageBps: number; maxPoolGapBps: number }): MinOut {
  const implied = BigInt(minUsdcOut(o.oraclePrice, 0, o.amountIn));
  const minOut = (o.poolOut * BigInt(10_000 - Math.round(o.slippageBps))) / 10_000n;
  const gap = (v: bigint) => (implied > 0n ? Number(((v - implied) * 10_000n) / implied) : 0);
  const base = { minOut, poolOut: o.poolOut, implied, gapBps: gap(o.poolOut), minUnderOracleBps: -gap(minOut) };
  if (minOut <= 0n) return { ...base, ok: false, reason: "pool quote is zero" };
  if (-base.gapBps > o.maxPoolGapBps) {
    return { ...base, ok: false, reason: `pool pays ${-base.gapBps} bps under the oracle (max ${o.maxPoolGapBps})` };
  }
  return { ...base, ok: true };
}
