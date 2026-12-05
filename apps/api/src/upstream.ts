import type { Context } from "hono";
import type { Seller, TapeEntry } from "@ix/shared";
import { buy, type BuyOptions, type BuyResult } from "@ix/payout";
import { orderIdOf } from "@ix/payin";

export class UpstreamError extends Error {
  constructor(message: string, readonly result: BuyResult) {
    super(message);
  }
}

/**
 * Buys one seller's output with the router's own account. Throws when the seller did not
 * deliver, so the paywall leaves the buyer uncharged. Every paid upstream purchase goes on the tape.
 */
export function makeBuyUpstream(
  opts: BuyOptions & {
    tape: TapeEntry[];
    buyFn?: typeof buy;
    /** Called after every purchase attempt, with the order id of the paid request. */
    onPurchase?: (orderId: string, seller: Seller, r: BuyResult) => void;
  },
) {
  const doBuy = opts.buyFn ?? buy;
  return async (seller: Seller, c: Context) => {
    const query = Object.fromEntries(new URL(c.req.url).searchParams);
    const r = await doBuy(seller, Object.keys(query).length ? { query } : {}, opts);
    const orderId = orderIdOf(c) ?? r.txId ?? "unknown";
    try {
      opts.onPurchase?.(orderId, seller, r);
    } catch (e) {
      console.error("upstream: onPurchase hook failed", e);
    }
    if (r.txId) {
      opts.tape.push({
        ts: new Date().toISOString(),
        orderId,
        kind: r.ok ? "FILL" : "FAIL",
        side: "buy",
        ens: seller.ens,
        amount: r.amount,
        asset: r.asset,
        txId: r.txId,
      });
    }
    if (!r.ok) throw new UpstreamError(r.refused ?? r.error ?? `seller answered ${r.status}`, r);
    return {
      seller: seller.ens,
      body: r.body,
      upstream: { txId: r.txId, amount: r.amount, asset: r.asset, payTo: r.payTo, latencyMs: r.latencyMs },
    };
  };
}
