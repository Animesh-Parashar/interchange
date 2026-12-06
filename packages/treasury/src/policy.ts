// Treasury policy. The model is told all of it; code enforces the caps, the pool-gap limit, the minimum
// output and human approval whatever the model answers.
export interface Policy {
  /** Keep enough USDC (0.0.429274) for this many packs. */
  usdcOrders: number;
  /** Minimum USDC the operator wants on hand, whatever the pack demand (a human policy choice; 0 = none). */
  usdcFloat: number;
  /** Orders expected per day when the tape has seen fewer. */
  expectedOrders: number;
  /** Most HBAR in for one swap. */
  maxSwapHbar: number;
  /** Most HBAR swapped per UTC day. */
  dailyHbar: number;
  /** HBAR never swapped away (fees, HBAR-priced sellers). */
  hbarReserve: number;
  /** No swap when the pool pays more than this under the oracle. */
  maxPoolGapBps: number;
  /** No swap when the bought price and the oracle disagree by more than this. */
  maxSignalGapBps: number;
  /** Minimum output tolerance below the fresh pool quote. */
  slippageBps: number;
  /** Slippage mandate sent with each Naysayer request: how far under Chainlink our minimum may sit. */
  naysayerSlippageBps: number;
  /**
   * Naysayer denials that are recorded but do not block. Each entry is a check name, or
   * POOL_DRIFT_NO_QUOTE for "no pool quote available" only.
   */
  naysayerAdvisory: string[];
  /** Most a price signal may cost, in tinybar. */
  signalMaxTinybar: bigint;
  /** Price-signal sellers to try first (labels). */
  signalPrefer: string[];
  intervalMin: number;
  enabled: boolean;
}

export const NO_QUOTE = "POOL_DRIFT_NO_QUOTE";

const num = (env: Record<string, string | undefined>, key: string, d: number, min = 0) => {
  const raw = env[key]?.replace(/\s+#.*$/, "").trim();
  if (!raw) return d;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min) throw new Error(`${key} must be a number >= ${min}, got ${JSON.stringify(raw)}`);
  return v;
};
const flag = (v: string | undefined) => /^(1|on|true|yes)$/i.test((v ?? "").trim());
const list = (v: string | undefined, d: string) =>
  (v ?? d)
    .replace(/\s+#.*$/, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function policyFromEnv(env: Record<string, string | undefined> = process.env): Policy {
  const testnet = (env.HEDERA_NETWORK ?? "testnet").replace(/\s+#.*$/, "").trim() !== "mainnet";
  const maxPoolGapBps = num(env, "TREASURY_MAX_POOL_GAP_BPS", testnet ? 600 : 300);
  const slippageBps = Math.min(num(env, "TREASURY_SLIPPAGE_BPS", 50), 100);
  return {
    usdcOrders: num(env, "TREASURY_USDC_ORDERS", 50, 1),
    usdcFloat: num(env, "TREASURY_USDC_FLOAT", 0, 0),
    expectedOrders: num(env, "TREASURY_EXPECTED_ORDERS", 20, 0),
    maxSwapHbar: num(env, "TREASURY_MAX_SWAP_HBAR", 5),
    dailyHbar: num(env, "TREASURY_DAILY_HBAR", 15),
    hbarReserve: num(env, "TREASURY_HBAR_RESERVE", 100),
    maxPoolGapBps,
    maxSignalGapBps: num(env, "TREASURY_MAX_SIGNAL_GAP_BPS", 300),
    slippageBps,
    naysayerSlippageBps: Math.min(num(env, "TREASURY_NAYSAYER_SLIPPAGE_BPS", maxPoolGapBps + slippageBps, 1), 1000),
    naysayerAdvisory: list(env.TREASURY_NAYSAYER_ADVISORY_CODES, NO_QUOTE).map((s) => s.toUpperCase()),
    signalMaxTinybar: BigInt(Math.round(num(env, "TREASURY_SIGNAL_MAX_HBAR", 0.02) * 1e8)),
    signalPrefer: list(env.TREASURY_SIGNAL_PREFER, "glasshouse-scout,oracle7,darwin-flow").map((s) => s.toLowerCase()),
    intervalMin: num(env, "TREASURY_INTERVAL_MIN", 60, 1),
    enabled: flag(env.TREASURY_ENABLED),
  };
}

/** USDC target in base units: the larger of the next packs' USDC demand and the operator's float. */
export function usdcTarget(usdcPerOrder: bigint, packs: number, floatUsdc: number): { target: bigint; basis: "pack demand" | "operator float" } {
  const demand = usdcPerOrder * BigInt(packs);
  const float = BigInt(Math.round(Math.max(floatUsdc, 0) * 1e6));
  return float > demand ? { target: float, basis: "operator float" } : { target: demand, basis: "pack demand" };
}
