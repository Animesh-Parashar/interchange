import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, loadSeed } from "./app.ts";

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

test("paid /buy over a real node server returns the body and settlement headers", async () => {
  const { serve } = await import("@hono/node-server");
  const { createPaywall, HEADER_TX } = await import("@ix/payin");
  const { encodePaymentSignatureHeader, decodePaymentRequiredHeader } = await import("@x402/core/http");
  const paywall = createPaywall({
    payTo: "0.0.5000",
    facilitators: [
      {
        getSupported: async () => ({
          kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }],
          extensions: [],
          signers: {},
        }),
        verify: async () => ({ isValid: true, payer: "0.0.6000" }),
        settle: async () => ({ success: true, transaction: "0.0.7162784@1700000000.000000001", network: "hedera:testnet", payer: "0.0.6000" }),
      },
    ],
  });
  const sellers = loadSeed("ix-test.eth");
  const seller = sellers.find((s) => s.asset === "HBAR")!;
  const app = createApp({ sellers: () => sellers, tape: () => [], paywall });
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as { port: number };
  try {
    const url = `http://127.0.0.1:${port}/buy/${seller.ens}`;
    const required = decodePaymentRequiredHeader((await fetch(url)).headers.get("PAYMENT-REQUIRED")!);
    const sig = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: required.resource,
      accepted: required.accepts[0]!,
      payload: { transaction: "dGVzdA==" },
    });
    const res = await fetch(url, { headers: { "PAYMENT-SIGNATURE": sig } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ensName: seller.ens, note: "upstream purchase not wired yet" });
    assert.equal(res.headers.get(HEADER_TX), "0.0.7162784@1700000000.000000001");
  } finally {
    server.close();
  }
});

test("/buy without a paywall is unavailable", async () => {
  const app = createApp({ sellers: () => [], tape: () => [] });
  assert.equal((await app.request("/buy/x.ix.eth")).status, 503);
  assert.deepEqual(await (await app.request("/.well-known/x402")).json(), { version: 1, resources: [] });
});

test("/buy prices from the ENS record, not the seed, when a resolver is set", async () => {
  const { createPaywall } = await import("@ix/payin");
  const { loadSeed } = await import("./app.ts");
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
  const seed = loadSeed("ix-test.eth");
  const onEns = { ...seed.find((s) => s.asset === "HBAR")!, price: "2000000" }; // edited on ENS
  const lookups: string[] = [];
  const app = createApp({
    sellers: () => seed,
    tape: () => [],
    paywall,
    resolveSeller: async (name) => (lookups.push(name), name === onEns.ens ? onEns : null),
  });

  const res = await app.request(`/buy/${onEns.ens}`);
  assert.equal(res.status, 402);
  const req = JSON.parse(Buffer.from(res.headers.get("PAYMENT-REQUIRED")!, "base64").toString()) as {
    accepts: { amount: string }[];
  };
  assert.equal(req.accepts[0]!.amount, "2100000"); // ENS price + 5% margin
  assert.ok(lookups.includes(onEns.ens));

  // In the seed but not on ENS: refused before any payment is asked for.
  const other = seed.find((s) => s.ens !== onEns.ens)!;
  assert.equal((await app.request(`/buy/${other.ens}`)).status, 404);
});

test("/resolve shows the seller as ENS has it and the /buy quote", async () => {
  const { loadSeed } = await import("./app.ts");
  const seed = loadSeed("ix-test.eth");
  const onEns = { ...seed.find((s) => s.asset === "HBAR")!, price: "2000000" };
  const app = createApp({ sellers: () => seed, tape: () => [], resolveSeller: async (n) => (n === onEns.ens ? onEns : null) });
  const res = await app.request(`/resolve/${onEns.ens}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { source: string; seller: { price: string }; buyQuote: { amount: string }[] };
  assert.equal(body.source, "ens");
  assert.equal(body.seller.price, "2000000");
  assert.equal(body.buyQuote[0]!.amount, "2100000");
  assert.equal((await app.request("/resolve/nobody.ix-test.eth")).status, 404);
});
