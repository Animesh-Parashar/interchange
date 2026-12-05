import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import type { Seller, TapeEntry } from "@ix/shared";
import { MemorySpendStore, SpendCaps, type BuyResult } from "@ix/payout";
import { makeBuyUpstream, UpstreamError } from "./upstream.ts";

const seller: Seller = {
  ens: "a.ix.eth", name: "a", endpoint: "https://a.example/x", method: "GET", price: "1000", asset: "HBAR",
  payTo: "0.0.5", category: "risk", own: false, status: "live",
  reliability: { probes: 0, success: 0, lastOk: null, consecutiveFails: 0 },
};
const base = { amount: "1000", asset: "HBAR", payTo: "0.0.5", latencyMs: 5, attempts: 1 };

function run(result: BuyResult, tape: TapeEntry[], seen: unknown[] = []) {
  const up = makeBuyUpstream({
    tape,
    signer: { account: "0.0.1" } as never,
    caps: new SpendCaps({}, new MemorySpendStore()),
    buyFn: async (_s, req) => (seen.push(req), result),
  });
  const app = new Hono();
  app.get("/buy/:n", async (c) => {
    try {
      return c.json(await up(seller, c));
    } catch (e) {
      return c.json({ error: (e as Error).message, upstream: e instanceof UpstreamError }, 502);
    }
  });
  return app;
}

test("forwards the query and records the fill", async () => {
  const tape: TapeEntry[] = [];
  const seen: unknown[] = [];
  const res = await run({ ...base, ok: true, status: 200, body: { v: 1 }, txId: "0.0.9@1.2" }, tape, seen)
    .request("/buy/a.ix.eth?pair=HBAR-USDC");
  assert.equal(res.status, 200);
  assert.deepEqual(seen[0], { query: { pair: "HBAR-USDC" } });
  assert.equal(tape[0]?.kind, "FILL");
  assert.equal(tape[0]?.side, "buy");
});

test("throws when the seller did not deliver, and logs a paid failure", async () => {
  const tape: TapeEntry[] = [];
  const res = await run({ ...base, ok: false, status: 500, body: null, txId: "0.0.9@1.3" }, tape).request("/buy/a.ix.eth");
  assert.equal(res.status, 502);
  assert.equal(((await res.json()) as { upstream: boolean }).upstream, true);
  assert.equal(tape[0]?.kind, "FAIL");
});

test("a refusal pays nothing and logs nothing", async () => {
  const tape: TapeEntry[] = [];
  const res = await run({ ...base, amount: "0", ok: false, status: 402, body: null, refused: "price above catalogue" }, tape)
    .request("/buy/a.ix.eth");
  assert.equal(res.status, 502);
  assert.equal(tape.length, 0);
});
