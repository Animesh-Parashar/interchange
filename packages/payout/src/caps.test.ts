import { test } from "node:test";
import assert from "node:assert/strict";
import { SpendCaps, capsFromEnv, MemorySpendStore } from "./caps.ts";

const HBAR = { perCall: 100n, perSellerDay: 250n, daily: 400n };

test("per-call cap refuses an amount above it", async () => {
  const caps = new SpendCaps({ HBAR });
  const r = await caps.reserve("a", "HBAR", 101n);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /per-call/);
});

test("per-seller daily cap counts across calls", async () => {
  const caps = new SpendCaps({ HBAR });
  assert.ok((await caps.reserve("a", "HBAR", 100n)).ok);
  assert.ok((await caps.reserve("a", "HBAR", 100n)).ok);
  const r = await caps.reserve("a", "HBAR", 100n);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /per-seller/);
  assert.ok((await caps.reserve("b", "HBAR", 100n)).ok, "another seller still has headroom");
});

test("global daily cap spans sellers", async () => {
  const caps = new SpendCaps({ HBAR });
  for (const s of ["a", "b", "c", "d"]) assert.ok((await caps.reserve(s, "HBAR", 100n)).ok);
  const r = await caps.reserve("e", "HBAR", 1n);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /daily cap/);
});

test("release gives the amount back once", async () => {
  const caps = new SpendCaps({ HBAR });
  const r = await caps.reserve("a", "HBAR", 100n);
  assert.ok(r.ok);
  await r.release();
  await r.release();
  assert.deepEqual(await caps.spent("a", "HBAR"), { today: 0n, seller: 0n });
});

test("counters reset on a new day", async () => {
  let now = new Date("2026-12-05T23:59:00Z");
  const caps = new SpendCaps({ HBAR }, new MemorySpendStore(), () => now);
  assert.ok((await caps.reserve("a", "HBAR", 100n)).ok);
  assert.ok((await caps.reserve("a", "HBAR", 100n)).ok);
  assert.equal((await caps.reserve("a", "HBAR", 100n)).ok, false);
  now = new Date("2026-12-06T00:01:00Z");
  assert.ok((await caps.reserve("a", "HBAR", 100n)).ok);
});

test("concurrent reservations cannot overshoot a cap", async () => {
  const caps = new SpendCaps({ HBAR });
  const rs = await Promise.all(Array.from({ length: 5 }, () => caps.reserve("a", "HBAR", 100n)));
  assert.equal(rs.filter((r) => r.ok).length, 2);
});

test("assets without caps are refused", async () => {
  const caps = new SpendCaps({ HBAR });
  const r = await caps.reserve("a", "0.0.429274", 1n);
  assert.equal(r.ok, false);
});

test("caps come from env, with a 20 HBAR daily default", () => {
  const t = capsFromEnv({ CAP_PER_CALL_TINYBAR: "5", CAP_PER_SELLER_DAY_TINYBAR: "7" });
  assert.deepEqual(t.HBAR, { perCall: 5n, perSellerDay: 7n, daily: 2_000_000_000n });
  assert.throws(() => capsFromEnv({ CAP_PER_CALL_TINYBAR: "1.5" }));
});
