import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";

test("/catalogue hides pruned sellers", async () => {
  const base = {
    endpoint: "https://x.example/a", method: "GET" as const, price: "1000", asset: "HBAR",
    payTo: "0.0.1", category: "risk" as const, own: false,
    reliability: { probes: 3, success: 1, lastOk: null, consecutiveFails: 0 },
  };
  const app = createApp({
    sellers: () => [
      { ...base, ens: "a.ix.eth", name: "a", status: "live" },
      { ...base, ens: "b.ix.eth", name: "b", status: "pruned" },
    ],
    tape: () => [],
  });
  const res = await app.request("/catalogue");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { count: number };
  assert.equal(body.count, 1);
});

test("seed parses and names sellers under the parent", async () => {
  const { loadSeed } = await import("./app.ts");
  const sellers = loadSeed("ix-test.eth");
  assert.ok(sellers.length >= 20);
  assert.ok(sellers.every((s) => s.ens.endsWith(".ix-test.eth")));
  assert.equal(new Set(sellers.map((s) => s.ens)).size, sellers.length);
});
