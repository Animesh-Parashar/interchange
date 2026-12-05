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

test("policy defaults: 5 HBAR per swap, 15 per day, approval above 3, off unless enabled", () => {
  assert.equal(policy.maxSwapHbar, 5);
  assert.equal(policy.dailyHbar, 15);
  assert.equal(policy.approvalHbar, 3);
  assert.equal(policy.intervalMin, 60);
  assert.equal(policy.enabled, false);
  assert.equal(policyFromEnv({ TREASURY_ENABLED: "on", TREASURY_MAX_SWAP_HBAR: "2" }).maxSwapHbar, 2);
  assert.equal(policyFromEnv({ TREASURY_SLIPPAGE_BPS: "400" }).slippageBps, 100);
  assert.throws(() => policyFromEnv({ TREASURY_DAILY_HBAR: "lots" }));
});

test("a swap within the caps and under the approval threshold goes ahead", () => {
  const s = sizeSwap(base());
  assert.equal(s.action, "SWAP");
  assert.equal(amt(s), 2n * H);
});

test("the per-swap cap cuts the model's size", () => {
  const s = sizeSwap(base({ decision: { action: "SWAP", hbarIn: 40, reason: "x" }, approved: true }));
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

test("above the approval threshold the swap waits for a human; an approval lifts only that", () => {
  const p = sizeSwap(base({ decision: { action: "SWAP", hbarIn: 4, reason: "x" } }));
  assert.equal(p.action, "PENDING");
  assert.equal(amt(p), 4n * H);
  const at = sizeSwap(base({ decision: { action: "SWAP", hbarIn: 3, reason: "x" } }));
  assert.equal(at.action, "SWAP");
  const ok = sizeSwap(base({ decision: { action: "SWAP", hbarIn: 4, reason: "x" }, approved: true }));
  assert.equal(ok.action, "SWAP");
  const capped = sizeSwap(base({ decision: { action: "SWAP", hbarIn: 4, reason: "x" }, approved: true, swappedToday: 13n * H }));
  assert.equal(amt(capped), 2n * H);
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

test("minimum output: the higher of the oracle floor and the pool quote less slippage", () => {
  // 3 HBAR at $0.04561758: implied 136852; floor at 50 bps 136167.
  const close = minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 136_500n, slippageBps: 50, maxPoolGapBps: 300 });
  assert.equal(close.implied, 136_852n);
  assert.equal(close.floor, 136_167n);
  assert.equal(close.poolMin, 135_817n);
  assert.equal(close.minOut, 136_167n);
  assert.equal(close.ok, true);
  const rich = minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 140_000n, slippageBps: 50, maxPoolGapBps: 300 });
  assert.equal(rich.minOut, 139_300n);
  assert.equal(rich.ok, true);
});

test("minimum output refuses a pool far under the oracle, or one that cannot fill the floor", () => {
  const far = minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 130_716n, slippageBps: 50, maxPoolGapBps: 300 });
  assert.equal(far.ok, false);
  assert.equal(far.gapBps, -448);
  assert.match(far.reason!, /448 bps under the oracle/);
  const thin = minOutFor({ amountIn: 3n * H, oraclePrice: 0.04561758, poolOut: 136_000n, slippageBps: 50, maxPoolGapBps: 300 });
  assert.equal(thin.ok, false);
  assert.match(thin.reason!, /under the minimum/);
});
