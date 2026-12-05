import { test } from "node:test";
import assert from "node:assert/strict";
import { marginBps, quoteOrder, OrderRate, type MarginParams } from "./pricing.ts";

const HBAR = 100_000_000n;
const params: MarginParams = {
  minBps: 500,
  maxBps: 2500,
  lowBalance: 50n * HBAR,
  healthyBalance: 500n * HBAR,
  busyOrdersPerHour: 20,
  feeReserve: 1_000_000n,
  minProfit: 1n,
};

test("margin is at its minimum when the router is rich and idle", () => {
  assert.equal(marginBps(params, { hbarBalance: 900n * HBAR, ordersLastHour: 0 }).bps, 500);
});

test("margin rises as the balance falls and with activity", () => {
  // balance at low: pressure 0.7 -> 500 + 2000 * 0.7
  assert.equal(marginBps(params, { hbarBalance: 50n * HBAR, ordersLastHour: 0 }).bps, 1900);
  // halfway between low and healthy: 0.7 * 0.5
  assert.equal(marginBps(params, { hbarBalance: 275n * HBAR, ordersLastHour: 0 }).bps, 1200);
  // busy and broke: maximum
  assert.equal(marginBps(params, { hbarBalance: 0n, ordersLastHour: 40 }).bps, 2500);
  // rich but busy: 0.3
  assert.equal(marginBps(params, { hbarBalance: 900n * HBAR, ordersLastHour: 20 }).bps, 1100);
});

test("quote = cost + margin rounded up", () => {
  const q = quoteOrder(params, 61_000_000n, { hbarBalance: 900n * HBAR, ordersLastHour: 0 });
  assert.ok(q.ok);
  assert.equal(q.margin, 3_050_000n);
  assert.equal(q.quote, 64_050_000n);
});

test("orders that would lose money are refused", () => {
  // 0.011 HBAR at 5%: margin 55_000 tinybar does not cover the 0.01 HBAR fee reserve
  const q = quoteOrder(params, 1_100_000n, { hbarBalance: 900n * HBAR, ordersLastHour: 0 });
  assert.equal(q.ok, false);
  assert.match(q.reason, /would lose money/);
});

test("orders the router cannot fund are refused", () => {
  const q = quoteOrder(params, 2n * HBAR, { hbarBalance: HBAR, ordersLastHour: 0 });
  assert.equal(q.ok, false);
  assert.match(q.reason, /exceeds router balance/);
});

test("order rate counts the last hour only", () => {
  const r = new OrderRate(1000);
  r.record(0);
  r.record(500);
  assert.equal(r.count(900), 2);
  assert.equal(r.count(1200), 1);
});
