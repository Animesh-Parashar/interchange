// Pricing: the router's margin over its upstream cost.
//
//   lowBalance  = clamp((healthy - balance) / (healthy - low), 0, 1)   0 when balance >= healthy, 1 at or below low
//   activity    = clamp(orders in the last hour / busyOrdersPerHour, 0, 1)   0 when idle
//   pressure    = 0.7 * lowBalance + 0.3 * activity
//   marginBps   = round(MARGIN_BPS_MIN + (MARGIN_BPS_MAX - MARGIN_BPS_MIN) * pressure)
//
//   margin = ceil(cost * marginBps / 10000); quote = cost + margin
//
// An order is refused when it would lose money: when the margin does not cover the per-order
// reserve for the router's own fees (HCS records) plus the minimum profit, or when the router
// cannot fund the upstream cost from its balance.

export interface MarginParams {
  minBps: number;
  maxBps: number;
  /** tinybar: at or below this the margin is at its maximum on the balance term. */
  lowBalance: bigint;
  /** tinybar: at or above this the balance term is zero. */
  healthyBalance: bigint;
  busyOrdersPerHour: number;
  /** tinybar kept back per order for the router's own transaction fees. */
  feeReserve: bigint;
  /** tinybar of profit an order must at least make. */
  minProfit: bigint;
}

const TINYBAR = 100_000_000n;

export function marginParamsFromEnv(env: Record<string, string | undefined> = process.env): MarginParams {
  const num = (k: string, d: number) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && env[k]?.trim() ? v : d;
  };
  const big = (k: string, d: bigint) => (env[k]?.trim() && /^\d+$/.test(env[k]!.trim()) ? BigInt(env[k]!.trim()) : d);
  const p: MarginParams = {
    minBps: num("MARGIN_BPS_MIN", 500),
    maxBps: num("MARGIN_BPS_MAX", 2500),
    lowBalance: big("ROUTER_LOW_BALANCE_TINYBAR", 50n * TINYBAR),
    healthyBalance: big("ROUTER_HEALTHY_BALANCE_TINYBAR", 500n * TINYBAR),
    busyOrdersPerHour: num("BUSY_ORDERS_PER_HOUR", 20),
    feeReserve: big("ORDER_FEE_RESERVE_TINYBAR", 1_000_000n),
    minProfit: big("ORDER_MIN_PROFIT_TINYBAR", 1n),
  };
  if (p.maxBps < p.minBps) throw new Error("MARGIN_BPS_MAX must be >= MARGIN_BPS_MIN");
  return p;
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

export interface MarginInput {
  hbarBalance: bigint;
  ordersLastHour: number;
}

export function marginBps(p: MarginParams, i: MarginInput): { bps: number; lowBalance: number; activity: number } {
  const span = Number(p.healthyBalance - p.lowBalance);
  const lowBalance = span > 0 ? clamp01(Number(p.healthyBalance - i.hbarBalance) / span) : i.hbarBalance <= p.lowBalance ? 1 : 0;
  const activity = p.busyOrdersPerHour > 0 ? clamp01(i.ordersLastHour / p.busyOrdersPerHour) : 0;
  const pressure = 0.7 * lowBalance + 0.3 * activity;
  const bps = Math.round(p.minBps + (p.maxBps - p.minBps) * pressure);
  return { bps, lowBalance: Math.round(lowBalance * 1000) / 1000, activity: Math.round(activity * 1000) / 1000 };
}

export type Quote =
  | { ok: true; cost: bigint; margin: bigint; quote: bigint; bps: number; profit: bigint; reason: string }
  | { ok: false; cost: bigint; margin: bigint; bps: number; reason: string };

export function quoteOrder(p: MarginParams, cost: bigint, i: MarginInput): Quote {
  const m = marginBps(p, i);
  const margin = (cost * BigInt(m.bps) + 9_999n) / 10_000n;
  const profit = margin - p.feeReserve;
  const why = `margin ${m.bps} bps (low-balance ${m.lowBalance}, activity ${m.activity})`;
  if (cost <= 0n) return { ok: false, cost, margin, bps: m.bps, reason: "nothing to buy" };
  if (cost > i.hbarBalance) {
    return { ok: false, cost, margin, bps: m.bps, reason: `cost ${cost} tinybar exceeds router balance ${i.hbarBalance}` };
  }
  if (profit < p.minProfit) {
    return {
      ok: false,
      cost,
      margin,
      bps: m.bps,
      reason: `would lose money: ${why} = ${margin} tinybar does not cover the ${p.feeReserve} tinybar fee reserve`,
    };
  }
  return { ok: true, cost, margin, quote: cost + margin, bps: m.bps, profit, reason: why };
}

/** Rolling count of orders, for the activity term. */
export class OrderRate {
  private times: number[] = [];
  constructor(private readonly windowMs = 3_600_000) {}
  record(at = Date.now()) {
    this.times.push(at);
  }
  count(at = Date.now()): number {
    this.times = this.times.filter((t) => at - t < this.windowMs);
    return this.times.length;
  }
}
