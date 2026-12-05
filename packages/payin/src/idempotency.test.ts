import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryIdempotencyStore } from "./idempotency.ts";

test("memory store reserves once, replays completed entries, expires stale ones", async () => {
  let now = 0;
  const store = new MemoryIdempotencyStore({ ttlMs: 1000, pendingTtlMs: 100, now: () => now });
  assert.deepEqual(await store.reserve("k", "fp"), { ok: true });
  const again = await store.reserve("k", "fp");
  assert.equal(again.ok, false);
  assert.equal(!again.ok && again.entry.state, "pending");

  now = 150; // pending reservation expired (e.g. a crashed request)
  assert.deepEqual(await store.reserve("k", "fp"), { ok: true });
  await store.complete("k", "fp", { status: 200, headers: [], body: "" });
  const done = await store.reserve("k", "fp");
  assert.equal(!done.ok && done.entry.state, "done");

  await store.release("k"); // completed entries are not released
  assert.equal((await store.reserve("k", "fp")).ok, false);

  now = 2000;
  assert.deepEqual(await store.reserve("k", "fp"), { ok: true });
});
