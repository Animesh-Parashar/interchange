// What the router sends a seller, for a probe or a pre-trade pack. Most sellers take a plain GET;
// a few need a query parameter or a JSON body before they will even quote a price.
import type { Seller } from "@ix/shared";
import { sellerLabel, type BuyRequest } from "@ix/payout";

export interface RequestContext {
  /** Only HBAR-USDC for now. */
  pair: "HBAR-USDC";
  /** Pool address for pool-health sellers that take one (`pool` query parameter). */
  pool?: string | undefined;
  /** Hedera account the router acts for; used by sellers that audit an account. */
  account?: string | undefined;
  /** A live seller URL, for sellers that check another seller. */
  sampleSellerUrl?: string | undefined;
  /** US dollars per HBAR, used to set the swap's minimum output. */
  hbarUsd?: number | null | undefined;
  /** Slippage the swap tolerates, in basis points (default 100). */
  slippageBps?: number | undefined;
  now?: Date;
}

/** Hedera testnet token ids in long-zero EVM form, for sellers that take EVM addresses. */
const longZero = (id: string) => `0x${BigInt(id.split(".")[2]!).toString(16).padStart(40, "0")}`;
const TESTNET = {
  whbar: "0.0.15058",
  usdc: "0.0.429274",
  saucerSwapRouter: "0.0.1414040",
  /** SaucerSwap V2 fee tier of the testnet WHBAR/USDC (0.0.429274) pool: 0.15%. */
  usdcPoolFee: 1500,
};

const AMOUNT_IN_TINYBAR = 100_000_000n; // 1 HBAR

/**
 * Minimum USDC out (6 decimals) for 1 HBAR at the given rate, less the slippage tolerance.
 * Without a rate (unpaid probes only check for a 402) it falls back to 1 unit.
 */
export function minUsdcOut(hbarUsd: number | null | undefined, slippageBps = 100): string {
  if (!hbarUsd || !Number.isFinite(hbarUsd) || hbarUsd <= 0) return "1";
  const expected = BigInt(Math.floor(hbarUsd * 1e6 * Number(AMOUNT_IN_TINYBAR / 100_000_000n)));
  const min = (expected * BigInt(10_000 - Math.min(Math.max(slippageBps, 0), 10_000))) / 10_000n;
  return (min > 0n ? min : 1n).toString();
}

/** Swap intent for HBAR -> USDC on SaucerSwap: 1 HBAR in, minimum out from the market rate, five minutes to run. */
export function swapIntent(ctx: RequestContext) {
  const now = ctx.now ?? new Date();
  return {
    kind: "SWAP_EXACT_IN",
    tokenIn: longZero(TESTNET.whbar),
    tokenOut: longZero(TESTNET.usdc),
    amountIn: AMOUNT_IN_TINYBAR.toString(),
    minAmountOut: minUsdcOut(ctx.hbarUsd, ctx.slippageBps),
    target: longZero(TESTNET.saucerSwapRouter),
    poolFee: TESTNET.usdcPoolFee,
    deadline: Math.floor(now.getTime() / 1000) + 300,
  };
}

/** Request for one seller. Sellers without an entry get a plain request to their listed endpoint. */
export function requestFor(seller: Pick<Seller, "ens" | "endpoint">, ctx: RequestContext): BuyRequest {
  const label = sellerLabel(seller);
  const query: Record<string, string> = {};
  if (ctx.pool && new URL(seller.endpoint).searchParams.has("pool")) query.pool = ctx.pool;
  switch (label) {
    case "naysayer":
      return { body: { intent: swapIntent(ctx) } };
    case "paidcheck":
      return { body: { resourceUrl: ctx.sampleSellerUrl ?? seller.endpoint } };
    case "shopper":
      if (ctx.sampleSellerUrl) query.url = ctx.sampleSellerUrl;
      break;
    case "alih-pnl":
    case "provenue":
      if (ctx.account) query.account = ctx.account;
      break;
  }
  return Object.keys(query).length ? { query } : {};
}
