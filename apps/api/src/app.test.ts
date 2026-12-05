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

test("/buy and discovery with a paywall", async () => {
  const { createPaywall } = await import("@ix/payin");
  const { loadSeed, marginQuote } = await import("./app.ts");
  const paywall = createPaywall({
    payTo: "0.0.5000",
    facilitators: [
      {
        getSupported: async () => ({
          kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }],
          extensions: [],
          signers: {},
        }),
        verify: async () => ({ isValid: false, invalidReason: "unused" }),
        settle: async () => ({ success: false, transaction: "", network: "hedera:testnet" }),
      },
    ],
  });
  const sellers = loadSeed("ix-test.eth");
  const app = createApp({ sellers: () => sellers, tape: () => [], paywall, publicBaseUrl: "https://ix.example" });

  const unknown = await app.request("/buy/nobody.ix-test.eth");
  assert.equal(unknown.status, 404);

  const seller = sellers.find((s) => s.asset === "HBAR")!;
  const res = await app.request(`/buy/${seller.ens}`);
  assert.equal(res.status, 402);
  assert.ok(res.headers.get("PAYMENT-REQUIRED"));

  const d = (await (await app.request("/.well-known/x402")).json()) as { resources: string[] };
  assert.deepEqual(d.resources, ["https://ix.example/buy/:ensName"]);

  assert.equal(marginQuote({ ...seller, price: "1000000" }, 500).amount, "1050000");
  assert.equal(marginQuote({ ...seller, price: "1" }, 500).amount, "2"); // rounds up

  assert.equal((await app.request("/catalogue")).status, 200);
});

test("/buy without a paywall is unavailable", async () => {
  const app = createApp({ sellers: () => [], tape: () => [] });
  assert.equal((await app.request("/buy/x.ix.eth")).status, 503);
  assert.deepEqual(await (await app.request("/.well-known/x402")).json(), { version: 1, resources: [] });
});
