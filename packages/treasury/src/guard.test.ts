import { test } from "node:test";
import assert from "node:assert/strict";
import { minOutFor, sizeSwap, type SizeInput, type Sized } from "./guard.ts";

const amt = (s: Sized) => (s.action === "HOLD" ? null : s.amountIn);
import { parseModelDecision } from "./decide.ts";
import { policyFromEnv } from "./policy.ts";

const H = 100_000_000n;
const policy = policyFromEnv({});
const base = (over: Partial<SizeInput> = {}): SizeInput => ({
  decision: { action: "SWAP", hbarIn: 2, reason: "USDC short" },
  policy,
  hbarBalance: 900n * H,
  swappedToday: 0n,
  oraclePrice: 0.0456,
  signalPrice: 0.0457,
  ...over,
});

test("policy defaults: 5 HBAR per swap, 15 per day, off unless enabled, pool gap 600 bps on testnet", () => {
  assert.equal(policy.maxSwapHbar, 5);
  assert.equal(policy.dailyHbar, 15);
  assert.equal(policy.intervalMin, 60);
  assert.equal(policy.enabled, false);
  assert.equal(policy.maxPoolGapBps, 600);
  assert.equal(policy.naysayerSlippageBps, 650);
  assert.deepEqual(policy.naysayerAdvisory, ["POOL_DRIFT_NO_QUOTE"]);
  assert.equal(policyFromEnv({ HEDERA_NETWORK: "mainnet" }).maxPoolGapBps, 300);
  assert.equal(policyFromEnv({ TREASURY_MAX_POOL_GAP_BPS: "450" }).maxPoolGapBps, 450);
  assert.deepEqual(policyFromEnv({ TREASURY_NAYSAYER_ADVISORY_CODES: "" }).naysayerAdvisory, []);
  assert.deepEqual(policyFromEnv({ TREASURY_NAYSAYER_ADVISORY_CODES: "pool_drift_no_quote, FEED_STALE" }).naysayerAdvisory, ["POOL_DRIFT_NO_QUOTE", "FEED_STALE"]);
  assert.equal(policyFromEnv({ TREASURY_NAYSAYER_SLIPPAGE_BPS: "5000" }).naysayerSlippageBps, 1000);
  assert.equal(policyFromEnv({ TREASURY_ENABLED: "on", TREASURY_MAX_SWAP_HBAR: "2" }).maxSwapHbar, 2);
  assert.equal(policyFromEnv({ TREASURY_SLIPPAGE_BPS: "400" }).slippageBps, 100);
  assert.throws(() => policyFromEnv({ TREASURY_DAILY_HBAR: "lots" }));
});

test("a swap within the caps may be proposed", () => {
  const s = sizeSwap(base());
  assert.equal(s.action, "SWAP");
  assert.equal(amt(s), 2n * H);
});

test("the per-swap cap cuts the model's size", () => {
  const s = sizeSwap(base({ decision: { action: "SWAP", hbarIn: 40, reason: "x" } }));
  assert.equal(s.action, "SWAP");
  assert.equal(amt(s), 5n * H);
  assert.match(s.notes.join(), /per-swap cap/);
});

test("the daily cap cuts the size, then holds once used up", () => {
  const cut = sizeSwap(base({ swappedToday: 14n * H }));
  assert.equal(amt(cut), 1n * H);
  assert.match(cut.notes.join(), /daily cap/);
  const held = sizeSwap(base({ swappedToday: 15n * H }));
  assert.equal(held.action, "HOLD");
  assert.match(held.action === "HOLD" ? held.reason : "", /daily cap/);
});

test("holds on the reserve, a missing oracle, or a bought price far from the oracle", () => {
  assert.equal(sizeSwap(base({ hbarBalance: 101n * H })).action, "HOLD");
  assert.equal(sizeSwap(base({ oraclePrice: null })).action, "HOLD");
  const far = sizeSwap(base({ signalPrice: 0.05 }));
  assert.equal(far.action, "HOLD");
  assert.match(far.action === "HOLD" ? far.reason : "", /bps from Chainlink/);
  assert.equal(sizeSwap(base({ decision: { action: "HOLD", hbarIn: 0, reason: "enough USDC" } })).action, "HOLD");
});

test("model output must be exactly {action, hbarIn, reason}", () => {
  assert.deepEqual(parseModelDecision('{"action":"SWAP","hbarIn":2.5,"reason":"short"}'), {
    ok: true,
    decision: { action: "SWAP", hbarIn: 2.5, reason: "short" },
  });
  assert.equal(parseModelDecision('{"action":"HOLD","hbarIn":0,"reason":"fine"}').ok, true);
  for (const bad of [
    "SWAP 3",
    '```json\n{"action":"SWAP","hbarIn":2,"reason":"x"}\n```',
    '{"action":"BUY","hbarIn":2,"reason":"x"}',
    '{"action":"SWAP","hbarIn":"2","reason":"x"}',
    '{"action":"SWAP","hbarIn":-1,"reason":"x"}',
    '{"action":"SWAP","hbarIn":0,"reason":"x"}',
    '{"action":"HOLD","hbarIn":3,"reason":"x"}',
    '{"action":"SWAP","hbarIn":2}',
    '{"action":"SWAP","hbarIn":2,"reason":""}',
    '{"action":"SWAP","hbarIn":2,"reason":"x","minOut":"1"}',
    '{"action":"SWAP","hbarIn":2,"reason":"x","token":"0.0.5449"}',
    '[{"action":"SWAP","hbarIn":2,"reason":"x"}]',
  ]) {
    assert.equal(parseModelDecision(bad).ok, false, bad);
  }
});

test("minimum output: the fresh pool quote less slippage, with its gap to the oracle", () => {
  // 3 HBAR at $0.04561758: implied 136852.
  const m = minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 130_716n, slippageBps: 50, maxPoolGapBps: 600 });
  assert.equal(m.ok, true);
  assert.equal(m.implied, 136_852n);
  assert.equal(m.poolOut, 130_716n);
  assert.equal(m.minOut, 130_062n);
  assert.equal(m.gapBps, -448);
  assert.equal(m.minUnderOracleBps, 496);
  // Naysayer's floor at a 650 bps mandate is under our minimum.
  assert.ok(m.minOut >= (m.implied * 9_350n) / 10_000n);
  const rich = minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 140_000n, slippageBps: 50, maxPoolGapBps: 600 });
  assert.equal(rich.minOut, 139_300n);
});

test("minimum output refuses a pool further under the oracle than the limit", () => {
  const far = minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 130_716n, slippageBps: 50, maxPoolGapBps: 300 });
  assert.equal(far.ok, false);
  assert.match(far.reason!, /448 bps under the oracle \(max 300\)/);
  assert.equal(minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 0n, slippageBps: 50, maxPoolGapBps: 600 }).ok, false);
});
