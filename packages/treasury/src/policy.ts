// Treasury policy. The model is told all of it; code enforces the caps, the approval threshold,
// the pool-gap limit and the minimum output whatever the model answers.
export interface Policy {
  /** Keep enough USDC (0.0.429274) for this many orders. */
  usdcOrders: number;
  /** Orders expected per day when the tape has seen fewer. */
  expectedOrders: number;
  /** Most HBAR in for one swap. */
  maxSwapHbar: number;
  /** Most HBAR swapped per UTC day. */
  dailyHbar: number;
  /** Swaps above this need `pnpm treasury:approve <id>`. */
  approvalHbar: number;
  /** HBAR never swapped away (fees, HBAR-priced sellers). */
  hbarReserve: number;
  /** No swap when the pool pays more than this under the oracle. */
  maxPoolGapBps: number;
  /** No swap when the bought price and the oracle disagree by more than this. */
  maxSignalGapBps: number;
  /** Minimum output tolerance below the oracle price and below the pool quote. */
  slippageBps: number;
  /** Most a price signal may cost, in tinybar. */
  signalMaxTinybar: bigint;
  /** Price-signal sellers to try first (labels). */
  signalPrefer: string[];
  intervalMin: number;
  enabled: boolean;
}

const num = (env: Record<string, string | undefined>, key: string, d: number, min = 0) => {
  const raw = env[key]?.replace(/\s+#.*$/, "").trim();
  if (!raw) return d;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min) throw new Error(`${key} must be a number >= ${min}, got ${JSON.stringify(raw)}`);
  return v;
};
const flag = (v: string | undefined) => /^(1|on|true|yes)$/i.test((v ?? "").trim());

export function policyFromEnv(env: Record<string, string | undefined> = process.env): Policy {
  return {
    usdcOrders: num(env, "TREASURY_USDC_ORDERS", 50, 1),
    expectedOrders: num(env, "TREASURY_EXPECTED_ORDERS", 20, 0),
    maxSwapHbar: num(env, "TREASURY_MAX_SWAP_HBAR", 5),
    dailyHbar: num(env, "TREASURY_DAILY_HBAR", 15),
    approvalHbar: num(env, "TREASURY_APPROVAL_HBAR", 3),
    hbarReserve: num(env, "TREASURY_HBAR_RESERVE", 100),
    maxPoolGapBps: num(env, "TREASURY_MAX_POOL_GAP_BPS", 300),
    maxSignalGapBps: num(env, "TREASURY_MAX_SIGNAL_GAP_BPS", 300),
    slippageBps: Math.min(num(env, "TREASURY_SLIPPAGE_BPS", 50), 100),
    signalMaxTinybar: BigInt(Math.round(num(env, "TREASURY_SIGNAL_MAX_HBAR", 0.02) * 1e8)),
    signalPrefer: (env.TREASURY_SIGNAL_PREFER ?? "oracle7,darwin-flow,glasshouse-scout")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    intervalMin: num(env, "TREASURY_INTERVAL_MIN", 60, 1),
    enabled: flag(env.TREASURY_ENABLED),
  };
}
