// A second opinion before any swap: Naysayer rules on the exact swap intent for 0.01 USDC over x402.
// Only a GRANTED ruling on the same intent hash lets the swap go ahead.
import { hashStruct, type Hex } from "viem";
import type { Seller } from "@ix/shared";
import type { BuyRequest, BuyResult } from "@ix/payout";
import type { swapIntent } from "@ix/router";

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

export interface Ruling {
  granted: boolean;
  /** Naysayer's ruling id. */
  id?: string;
  reason: string;
  /** Failing checks with their detail. */
  failing: string[];
  hcsSeq?: string;
  hcsTopic?: string;
  hcsUrl?: string;
  /** Our x402 payment for the ruling. */
  payment: { txId?: string; amount: string; asset: string };
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads a ruling. GRANTED only if Naysayer says so, the signed verdict agrees, and it is for our intent. */
export function readRuling(body: unknown, it: SwapIntent, r: Pick<BuyResult, "txId" | "amount" | "asset">): Ruling {
  const payment = { txId: r.txId, amount: r.amount, asset: r.asset };
  if (!isObj(body)) return { granted: false, reason: "no ruling in the answer", failing: [], payment };
  const failing = Array.isArray(body.checks)
    ? body.checks.filter((c: any) => isObj(c) && c.ok === false).map((c: any) => `${c.name}: ${String(c.detail ?? "").slice(0, 160)}`)
    : [];
  const hcs = isObj(body.hcs) ? body.hcs : {};
  const base = {
    id: typeof body.id === "string" ? body.id : undefined,
    failing,
    hcsSeq: hcs.seq !== undefined ? String(hcs.seq) : isObj(body.verdict) ? String(body.verdict.hcsSeq ?? "") || undefined : undefined,
    hcsTopic: typeof hcs.topic === "string" ? hcs.topic : undefined,
    hcsUrl: typeof hcs.url === "string" ? hcs.url : undefined,
    payment,
  };
  const said = body.granted === true && isObj(body.verdict) && body.verdict.granted === true;
  const ours = intentHash(it).toLowerCase();
  const theirs = String(body.intentHash ?? (isObj(body.verdict) ? body.verdict.intentHash : "")).toLowerCase();
  if (said && theirs !== ours) return { ...base, granted: false, reason: `ruling is for intent ${theirs}, not ours (${ours})` };
  const reason = typeof body.explanation === "string" ? body.explanation : said ? "GRANTED" : `DENIED (${body.reasonName ?? "unknown"})`;
  return { ...base, granted: said, reason: reason.slice(0, 300) };
}

/** Pays Naysayer for one ruling on `intent`. Any failure to get a ruling counts as not granted. */
export async function askNaysayer(o: {
  seller: Seller;
  intent: SwapIntent;
  buy: (s: Seller, req: BuyRequest) => Promise<BuyResult>;
  onPurchase?: (s: Seller, r: BuyResult) => void;
}): Promise<Ruling> {
  const r = await o.buy(o.seller, { body: { intent: o.intent } });
  o.onPurchase?.(o.seller, r);
  if (!r.ok) {
    return {
      granted: false,
      reason: `no ruling: ${r.refused ?? r.error ?? `status ${r.status}`}`,
      failing: [],
      payment: { txId: r.txId, amount: r.amount, asset: r.asset },
    };
  }
  return readRuling(r.body, o.intent, r);
}
