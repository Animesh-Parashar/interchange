// A second opinion before any swap: Naysayer rules on the exact swap intent for 0.01 USDC over x402.
// Its denials veto the swap, except the ones the policy marks advisory (by default only "no pool quote
// available", which it returns for every pool its quoter cannot price); those are recorded and do not block.
import { hashStruct, type Hex } from "viem";
import type { Seller } from "@ix/shared";
import { jsonBody, type BuyRequest, type BuyResult, type SellerAdapter } from "@ix/payout";
import type { swapIntent } from "@ix/router";
import { NO_QUOTE } from "./policy.ts";

export type SwapIntent = ReturnType<typeof swapIntent>;

const ZERO = "0x0000000000000000000000000000000000000000";
const INTENT_TYPES = {
  Intent: [
    { name: "kind", type: "uint8" },
    { name: "tokenIn", type: "address" },
    { name: "tokenOut", type: "address" },
    { name: "amountIn", type: "uint256" },
    { name: "minAmountOut", type: "uint256" },
    { name: "target", type: "address" },
    { name: "poolFee", type: "uint24" },
    { name: "deadline", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

/** EIP-712 struct hash of the intent, as Naysayer computes it (memo excluded, nonce 0). */
export function intentHash(it: SwapIntent): Hex {
  return hashStruct({
    primaryType: "Intent",
    types: INTENT_TYPES,
    data: {
      kind: it.kind === "SWAP_EXACT_IN" ? 0 : 1,
      tokenIn: it.tokenIn as Hex,
      tokenOut: (it.tokenOut ?? ZERO) as Hex,
      amountIn: BigInt(it.amountIn),
      minAmountOut: BigInt(it.minAmountOut),
      target: it.target as Hex,
      poolFee: it.poolFee,
      deadline: BigInt(it.deadline),
      nonce: 0n,
    },
  });
}

export interface FailedCheck {
  name: string;
  code?: number;
  detail: string;
}

export interface Ruling {
  /** Naysayer granted the swap. */
  granted: boolean;
  /** The swap may go ahead: granted, or denied only by advisory checks. */
  allowed: boolean;
  /** Denied, but only by advisory checks. */
  advisory: boolean;
  /** Naysayer's ruling id. */
  id?: string;
  reason: string;
  /** Failing checks with their detail. */
  failing: string[];
  failedChecks: FailedCheck[];
  hcsSeq?: string;
  hcsTopic?: string;
  hcsUrl?: string;
  /** Our x402 payment for the ruling. */
  payment: { txId?: string; amount: string; asset: string };
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a failed check is one the policy treats as advisory. */
export function isAdvisory(c: FailedCheck, advisory: string[]): boolean {
  return advisory.some((a) =>
    a === NO_QUOTE ? c.name === "POOL_DRIFT" && /no pool quote available/i.test(c.detail) : a === c.name.toUpperCase(),
  );
}

/**
 * Reads a ruling. GRANTED only if Naysayer says so and the signed verdict agrees. Allowed when granted, or when
 * every failing check is advisory and the critic did not deny for a reason of its own. Either way the ruling
 * must be for our intent hash.
 */
export function readRuling(body: unknown, it: SwapIntent, r: Pick<BuyResult, "txId" | "amount" | "asset">, advisory: string[] = []): Ruling {
  const payment = { txId: r.txId, amount: r.amount, asset: r.asset };
  const none = (reason: string, extra: Partial<Ruling> = {}): Ruling => ({ granted: false, allowed: false, advisory: false, reason, failing: [], failedChecks: [], payment, ...extra });
  if (!isObj(body)) return none("no ruling in the answer");
  const failedChecks: FailedCheck[] = Array.isArray(body.checks)
    ? body.checks
        .filter((c: any) => isObj(c) && c.ok === false)
        .map((c: any) => ({ name: String(c.name), ...(typeof c.code === "number" ? { code: c.code } : {}), detail: String(c.detail ?? "").slice(0, 160) }))
    : [];
  const hcs = isObj(body.hcs) ? body.hcs : {};
  const base = {
    id: typeof body.id === "string" ? body.id : undefined,
    failing: failedChecks.map((c) => `${c.name}: ${c.detail}`),
    failedChecks,
    hcsSeq: hcs.seq !== undefined ? String(hcs.seq) : isObj(body.verdict) ? String(body.verdict.hcsSeq ?? "") || undefined : undefined,
    hcsTopic: typeof hcs.topic === "string" ? hcs.topic : undefined,
    hcsUrl: typeof hcs.url === "string" ? hcs.url : undefined,
  };
  const said = body.granted === true && isObj(body.verdict) && body.verdict.granted === true;
  const ours = intentHash(it).toLowerCase();
  const theirs = String(body.intentHash ?? (isObj(body.verdict) ? body.verdict.intentHash : "")).toLowerCase();
  if (theirs !== ours) return none(`ruling is for intent ${theirs || "(none)"}, not ours (${ours})`, base);
  const reason = (typeof body.explanation === "string" ? body.explanation : said ? "GRANTED" : `DENIED (${body.reasonName ?? "unknown"})`).slice(0, 300);
  if (said) return { ...base, granted: true, allowed: true, advisory: false, reason, payment };

  const critic = isObj(body.critic) ? body.critic : {};
  const advisoryCodes = new Set(failedChecks.filter((c) => isAdvisory(c, advisory)).map((c) => c.code));
  const criticOwnDenial = critic.decision === "DENY" && !(typeof critic.code === "number" && advisoryCodes.has(critic.code));
  const onlyAdvisory = failedChecks.length > 0 && failedChecks.every((c) => isAdvisory(c, advisory)) && !criticOwnDenial;
  return { ...base, granted: false, allowed: onlyAdvisory, advisory: onlyAdvisory, reason, payment };
}

/** Naysayer request body: the intent plus our slippage mandate (Naysayer clamps it to 1-1000 bps). */
export const naysayerAdapter: SellerAdapter = jsonBody((req) => {
  const b = req.body;
  if (!isObj(b) || !isObj(b.intent) || typeof b.intent.kind !== "string") return "body must carry a swap intent with a kind";
  return { intent: b.intent, ...(isObj(b.context) ? { context: b.context } : {}) };
});

/** Pays Naysayer for one ruling on `intent`. Any failure to get a ruling counts as a blocking denial. */
export async function askNaysayer(o: {
  seller: Seller;
  intent: SwapIntent;
  buy: (s: Seller, req: BuyRequest) => Promise<BuyResult>;
  onPurchase?: (s: Seller, r: BuyResult) => void;
  advisory?: string[];
  /** Slippage mandate in bps under Chainlink; omitted means Naysayer's default (100). */
  maxSlippageBps?: number;
}): Promise<Ruling> {
  const context = o.maxSlippageBps ? { mandate: { maxSlippageBps: o.maxSlippageBps } } : undefined;
  const r = await o.buy(o.seller, { body: { intent: o.intent, ...(context ? { context } : {}) } });
  o.onPurchase?.(o.seller, r);
  if (!r.ok) {
    return {
      granted: false,
      allowed: false,
      advisory: false,
      reason: `no ruling: ${r.refused ?? r.error ?? `status ${r.status}`}`,
      failing: [],
      failedChecks: [],
      payment: { txId: r.txId, amount: r.amount, asset: r.asset },
    };
  }
  return readRuling(r.body, o.intent, r, o.advisory);
}
