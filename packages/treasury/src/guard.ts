// Code-side limits on the model's choice: per-swap and daily caps, the HBAR reserve, human approval
// above a threshold, oracle and bought-price agreement, and the minimum output from a fresh pool quote.
import { minUsdcOut } from "@ix/router";
import type { ModelDecision } from "./decide.ts";
import type { Policy } from "./policy.ts";

export const TINYBAR = 100_000_000n;
export const hbarToTinybar = (hbar: number) => BigInt(Math.round(hbar * 1e8));
export const tinybarToHbar = (t: bigint) => Number(t) / 1e8;

export type Sized =
  | { action: "HOLD"; reason: string; notes: string[] }
  | { action: "SWAP" | "PENDING"; amountIn: bigint; notes: string[] };

export interface SizeInput {
  decision: ModelDecision;
  policy: Policy;
  /** tinybar */
  hbarBalance: bigint;
  /** tinybar already swapped (or approved and pending) today */
  swappedToday: bigint;
  oraclePrice: number | null;
  signalPrice: number | null;
  /** Set when a human approved this exact swap: the approval threshold no longer applies. */
  approved?: boolean;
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
  if (!i.oraclePrice) return hold("no Chainlink HBAR/USD price; minimum output cannot be set");
  if (i.signalPrice && bps(i.signalPrice, i.oraclePrice) > i.policy.maxSignalGapBps) {
    return hold(`bought price ${i.signalPrice} is ${bps(i.signalPrice, i.oraclePrice)} bps from Chainlink ${i.oraclePrice}`);
  }
  if (!i.approved && amount > hbarToTinybar(i.policy.approvalHbar)) {
    notes.push(`above the ${i.policy.approvalHbar} HBAR approval threshold`);
    return { action: "PENDING", amountIn: amount, notes };
  }
  return { action: "SWAP", amountIn: amount, notes };
}

export interface MinOut {
  ok: boolean;
  /** USDC units the swap must return or revert. */
  minOut: bigint;
  /** Oracle-implied output with no slippage. */
  implied: bigint;
  /** Oracle floor: implied less slippage. */
  floor: bigint;
  /** Pool quote less slippage. */
  poolMin: bigint;
  /** Pool quote vs oracle-implied, negative when the pool pays less. */
  gapBps: number;
  reason?: string;
}

/**
 * Minimum output: the higher of the oracle floor and the fresh pool quote less slippage. Refused when the
 * pool pays more than `maxPoolGapBps` under the oracle, or cannot return the minimum at all.
 */
export function minOutFor(o: { amountIn: bigint; oraclePrice: number; poolOut: bigint; slippageBps: number; maxPoolGapBps: number }): MinOut {
  const implied = BigInt(minUsdcOut(o.oraclePrice, 0, o.amountIn));
  const floor = BigInt(minUsdcOut(o.oraclePrice, o.slippageBps, o.amountIn));
  const poolMin = (o.poolOut * BigInt(10_000 - Math.round(o.slippageBps))) / 10_000n;
  const minOut = floor > poolMin ? floor : poolMin;
  const gapBps = implied > 0n ? Number(((o.poolOut - implied) * 10_000n) / implied) : 0;
  const base = { minOut, implied, floor, poolMin, gapBps };
  if (-gapBps > o.maxPoolGapBps) {
    return { ...base, ok: false, reason: `pool pays ${-gapBps} bps under the oracle (max ${o.maxPoolGapBps})` };
  }
  if (o.poolOut < minOut) return { ...base, ok: false, reason: `pool quote ${o.poolOut} is under the minimum ${minOut}` };
  return { ...base, ok: true };
}
