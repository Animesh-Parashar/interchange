// What the treasury looks at before deciding: USDC demand from the tape and the catalogue, runway in
// orders for each asset, and one HBAR/USD price bought over x402 from a price-signal seller.
import type { Seller, TapeEntry } from "@ix/shared";
import type { BuyRequest, BuyResult } from "@ix/payout";
import { PACK_CATEGORIES } from "@ix/router";

export interface Demand {
  /** USDC base units one order is expected to spend upstream. */
  usdcPerOrder: bigint;
  /** Tinybar one order is expected to spend upstream. */
  hbarPerOrder: bigint;
  /** Where the per-order figures came from. */
  basis: "tape" | "catalogue";
  /** USDC-priced sellers a pack can route to, one per category. */
  usdcParts: { ens: string; category: string; price: string }[];
  /** Buyer orders filled in the window. */
  ordersSeen: number;
  /** Orders planned for: the larger of the policy's expectation and what the tape saw. */
  expectedOrders: number;
  /** USDC needed for the expected orders. */
  pendingUsdc: bigint;
}

type Listing = Pick<Seller, "ens" | "asset" | "price" | "category" | "status">;

/**
 * Per-order spend in each asset. From the tape when it has seen upstream buys in the window (average per
 * order, worst of tape and catalogue); otherwise from the catalogue: in each pack category, the preferred
 * seller if one is listed there, else the cheapest seller in that asset.
 */
export function demand(o: {
  tape: TapeEntry[];
  sellers: Listing[];
  usdc: string;
  expectedOrders: number;
  prefer?: string[];
  now?: Date;
  windowH?: number;
}): Demand {
  const now = o.now ?? new Date();
  const since = now.getTime() - (o.windowH ?? 24) * 3_600_000;
  const live = o.sellers.filter((s) => s.status !== "pruned");
  const prefer = new Set((o.prefer ?? []).map((p) => p.toLowerCase()));

  const usdcParts: Demand["usdcParts"] = [];
  let catUsdc = 0n;
  let catHbar = 0n;
  for (const category of PACK_CATEGORIES) {
    const inCat = live.filter((s) => s.category === category);
    const preferred = inCat.find((s) => prefer.has(s.ens.toLowerCase()));
    const cheapest = (asset: string) =>
      inCat.filter((s) => s.asset === asset).sort((a, b) => (BigInt(a.price) < BigInt(b.price) ? -1 : 1))[0];
    const u = preferred ? (preferred.asset === o.usdc ? preferred : undefined) : cheapest(o.usdc);
    const h = preferred ? (preferred.asset === "HBAR" ? preferred : undefined) : cheapest("HBAR");
    if (u) {
      catUsdc += BigInt(u.price);
      usdcParts.push({ ens: u.ens, category, price: u.price });
    }
    if (h) catHbar += BigInt(h.price);
  }

  const recent = o.tape.filter((t) => Date.parse(t.ts) >= since && t.kind === "FILL" && !t.orderId.startsWith("probe_"));
  const buyerOrders = new Set(recent.filter((t) => t.side === "sell").map((t) => t.orderId));
  const perOrder = new Map<string, { usdc: bigint; hbar: bigint }>();
  for (const t of recent.filter((x) => x.side === "buy")) {
    const p = perOrder.get(t.orderId) ?? { usdc: 0n, hbar: 0n };
    if (t.asset === o.usdc) p.usdc += BigInt(t.amount);
    else if (t.asset === "HBAR" || t.asset === "0.0.0") p.hbar += BigInt(t.amount);
    perOrder.set(t.orderId, p);
  }
  const n = BigInt(perOrder.size);
  const tapeUsdc = n ? [...perOrder.values()].reduce((a, p) => a + p.usdc, 0n) / n : 0n;
  const tapeHbar = n ? [...perOrder.values()].reduce((a, p) => a + p.hbar, 0n) / n : 0n;
  const max = (a: bigint, b: bigint) => (a > b ? a : b);
  const usdcPerOrder = n ? max(tapeUsdc, catUsdc) : catUsdc;
  const hbarPerOrder = n ? max(tapeHbar, catHbar) : catHbar;
  const expectedOrders = Math.max(o.expectedOrders, buyerOrders.size);
  return {
    usdcPerOrder,
    hbarPerOrder,
    basis: n ? "tape" : "catalogue",
    usdcParts,
    ordersSeen: buyerOrders.size,
    expectedOrders,
    pendingUsdc: usdcPerOrder * BigInt(expectedOrders),
  };
}

/** Whole orders the balance covers (null when an order costs nothing in that asset). */
export function runway(balance: bigint, perOrder: bigint): number | null {
  if (perOrder <= 0n) return null;
  return balance > 0n ? Number(balance / perOrder) : 0;
}

const PRICE_KEYS = /^(price|priceUsd|price_usd|hbarUsd|hbar_usd|usd|mid|last|spot)$/i;

/** An HBAR/USD price from a seller's JSON answer: the first plausible number under a price-like key. */
export function extractHbarUsd(body: unknown, depth = 0): number | null {
  if (depth > 4 || body === null || typeof body !== "object") return null;
  const entries = Object.entries(body as Record<string, unknown>);
  for (const [k, v] of entries) {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d*\.\d+$/.test(v) ? Number(v) : NaN;
    if (PRICE_KEYS.test(k) && Number.isFinite(n) && n > 0.001 && n < 10) return n;
  }
  for (const [, v] of entries) {
    const n = extractHbarUsd(v, depth + 1);
    if (n !== null) return n;
  }
  return null;
}

export interface BoughtSignal {
  ens: string;
  price: number;
  txId?: string;
  amount: string;
  asset: string;
  latencyMs: number;
}

/** HBAR-priced price-signal sellers under the cap, preferred labels first, then cheapest. */
export function signalCandidates(sellers: Seller[], prefer: string[], maxTinybar: bigint): Seller[] {
  const rank = (s: Seller) => {
    const i = prefer.indexOf(s.ens.split(".")[0]!.toLowerCase());
    return i < 0 ? prefer.length : i;
  };
  return sellers
    .filter((s) => s.category === "price-signal" && s.asset === "HBAR" && s.status !== "pruned" && BigInt(s.price) <= maxTinybar)
    .sort((a, b) => rank(a) - rank(b) || (BigInt(a.price) < BigInt(b.price) ? -1 : BigInt(a.price) > BigInt(b.price) ? 1 : 0));
}

/**
 * Buys one HBAR/USD price. Tries at most `attempts` sellers; a seller that delivers something without a
 * readable price counts as an attempt. Every purchase is reported to `onPurchase` (ledger COST line).
 */
export async function buySignal(o: {
  sellers: Seller[];
  prefer: string[];
  maxTinybar: bigint;
  buy: (s: Seller, req: BuyRequest) => Promise<BuyResult>;
  onPurchase?: (s: Seller, r: BuyResult) => void;
  attempts?: number;
  log?: (m: string) => void;
}): Promise<BoughtSignal | null> {
  const log = o.log ?? (() => {});
  for (const s of signalCandidates(o.sellers, o.prefer, o.maxTinybar).slice(0, o.attempts ?? 2)) {
    const r = await o.buy(s, {});
    o.onPurchase?.(s, r);
    const price = r.ok ? extractHbarUsd(r.body) : null;
    if (price !== null) return { ens: s.ens, price, txId: r.txId, amount: r.amount, asset: r.asset, latencyMs: r.latencyMs };
    log(`price signal from ${s.ens} unusable: ${r.ok ? "no HBAR/USD price in the answer" : (r.refused ?? r.error ?? `status ${r.status}`)}`);
  }
  return null;
}
