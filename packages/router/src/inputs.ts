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
  /** US dollars per HBAR from the network exchange rate; the swap's reference price when `swapRef` is absent. */
  hbarUsd?: number | null | undefined;
  /**
   * Reference HBAR/USD for the swap's minimum output, preferred over `hbarUsd`: Chainlink HBAR/USD on
   * Hedera, or a price bought from a price-signal seller. Risk sellers check the minimum against Chainlink,
   * which can sit a percent or more above the network exchange rate.
   */
  swapRef?: { price: number; source: string } | null | undefined;
  /** Slippage the swap tolerates below the reference price, in basis points (default 50). */
  slippageBps?: number | undefined;
  /** HBAR in, in tinybar (default 1 HBAR). */
  amountIn?: bigint | undefined;
  /** A higher minimum output to use instead, e.g. from a fresh pool quote; never lowers the reference floor. */
  minAmountOut?: bigint | string | undefined;
  /** Why the swap is wanted, for sellers that read a memo. */
  memo?: string | undefined;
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
export const DEFAULT_SLIPPAGE_BPS = 50;

/**
 * Minimum USDC out (6 decimals) for `amountIn` tinybar at the given HBAR/USD price, less the slippage
 * tolerance. The price is taken to 8 decimals and the output rounded down the way an on-chain Chainlink
 * consumer does (amountIn * answer * 1e6 / 1e16), so a minimum set from a Chainlink answer with slippage
 * at or under a checker's tolerance is never below that checker's floor.
 * Without a price (unpaid probes only check for a 402) it falls back to 1 unit.
 */
export function minUsdcOut(hbarUsd: number | null | undefined, slippageBps = DEFAULT_SLIPPAGE_BPS, amountIn = AMOUNT_IN_TINYBAR): string {
  if (!hbarUsd || !Number.isFinite(hbarUsd) || hbarUsd <= 0 || amountIn <= 0n) return "1";
  const answer = BigInt(Math.round(hbarUsd * 1e8));
  const expected = (amountIn * answer * 1_000_000n) / 10n ** 16n;
  const min = (expected * BigInt(10_000 - Math.min(Math.max(Math.floor(slippageBps), 0), 10_000))) / 10_000n;
  return (min > 0n ? min : 1n).toString();
}

/** The price the swap's minimum output is set from: the reference price when given, else the network rate. */
export function swapPrice(ctx: Pick<RequestContext, "swapRef" | "hbarUsd">): { price: number; source: string } | null {
  if (ctx.swapRef && Number.isFinite(ctx.swapRef.price) && ctx.swapRef.price > 0) return ctx.swapRef;
  if (ctx.hbarUsd && Number.isFinite(ctx.hbarUsd) && ctx.hbarUsd > 0) return { price: ctx.hbarUsd, source: "hedera-exchange-rate" };
  return null;
}

/**
 * Swap intent for HBAR -> USDC (0.0.429274) on SaucerSwap V2 through the WHBAR/USDC 0.15% pool: 1 HBAR in
 * unless set, minimum out from the reference price (or a higher pool-based minimum), five minutes to run.
 */
export function swapIntent(ctx: RequestContext) {
  const now = ctx.now ?? new Date();
  const amountIn = ctx.amountIn ?? AMOUNT_IN_TINYBAR;
  const floor = BigInt(minUsdcOut(swapPrice(ctx)?.price, ctx.slippageBps, amountIn));
  const asked = ctx.minAmountOut === undefined ? 0n : BigInt(ctx.minAmountOut);
  return {
    kind: "SWAP_EXACT_IN",
    tokenIn: longZero(TESTNET.whbar),
    tokenOut: longZero(TESTNET.usdc),
    amountIn: amountIn.toString(),
    minAmountOut: (asked > floor ? asked : floor).toString(),
    target: longZero(TESTNET.saucerSwapRouter),
    poolFee: TESTNET.usdcPoolFee,
    deadline: Math.floor(now.getTime() / 1000) + 300,
    ...(ctx.memo ? { memo: ctx.memo.slice(0, 280) } : {}),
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
