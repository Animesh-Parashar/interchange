import { test } from "node:test";
import assert from "node:assert/strict";
import type { Decision, Seller } from "@ix/shared";
import { ProbeBook } from "./book.ts";
import { Catalogue } from "./catalogue.ts";
import { createProber, unpaidCheck } from "./probe.ts";

const seller = (label: string, over: Partial<Seller> = {}): Seller => ({
  ens: `${label}.interchange.eth`,
  name: label,
  endpoint: `https://${label}.example.com/x`,
  method: "GET",
  price: "1000000",
  asset: "HBAR",
  payTo: "0.0.111",
  category: "price-signal",
  reliability: { probes: 0, success: 0, lastOk: null, consecutiveFails: 0 },
  status: "unverified",
  own: false,
  ...over,
});

const terms = (amount = "1000000", payTo = "0.0.111") =>
  Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: "https://a.example.com/x", description: "HBAR price gap between venues" },
      accepts: [{ scheme: "exact", network: "hedera:testnet", amount, asset: "0.0.0", payTo, maxTimeoutSeconds: 60, extra: { feePayer: "0.0.7" } }],
    }),
  ).toString("base64");

test("unpaid check passes on a 402 with the listed price and payTo, and reads the description", async () => {
  const f = (async () => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": terms() } })) as typeof fetch;
  const r = await unpaidCheck(seller("a"), {}, { fetch: f });
  assert.equal(r.ok, true);
  assert.equal(r.description, "HBAR price gap between venues");
  const wrongPayTo = (async () => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": terms("1000000", "0.0.999") } })) as typeof fetch;
  assert.match((await unpaidCheck(seller("a"), {}, { fetch: wrongPayTo })).reason, /payTo mismatch/);
  const cheaper = (async () => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": terms("500000") } })) as typeof fetch;
  assert.match((await unpaidCheck(seller("a"), {}, { fetch: cheaper })).reason, /differs from listed/);
  const up = (async () => new Response("ok", { status: 200 })) as typeof fetch;
  assert.match((await unpaidCheck(seller("a"), {}, { fetch: up })).reason, /expected 402, got 200/);
});

test("three failed checks prune (decision logged, on-chain off), a pass readmits", async () => {
  const book = new ProbeBook();
  const catalogue = new Catalogue({ seed: () => [seller("a")], book });
  const decisions: Decision[] = [];
  let up = false;
  let pruneCalls = 0;
  const prober = createProber({
    catalogue,
    book,
    check: async () => ({ ok: up, status: up ? 402 : 0, latencyMs: 1, reason: up ? "ok" : "unreachable" }),
    prune: async () => (pruneCalls++, "0xabc"),
    pruneOnchain: false,
    onDecision: (d) => void decisions.push(d),
    log: () => {},
  });
  for (let i = 0; i < 3; i++) await prober.runOnce();
  assert.equal(catalogue.get("a.interchange.eth")!.seller.status, "pruned");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.type, "PRUNE");
  assert.match(decisions[0]!.reason, /3 consecutive failed checks.*on-chain prune off/);
  assert.equal(pruneCalls, 0);
  up = true;
  await prober.runOnce();
  const e = catalogue.get("a.interchange.eth")!;
  assert.equal(e.seller.status, "live");
  assert.equal(e.seller.reliability.probes, 4);
  assert.equal(e.seller.reliability.success, 0.25);
  assert.match(decisions[1]!.reason, /readmitted/);
});

test("on-chain prune runs only behind the flag", async () => {
  const book = new ProbeBook();
  const catalogue = new Catalogue({ seed: () => [seller("a")], resolve: async (ens) => ({ seller: seller("a", { ens }), resolver: "0x1" }), book });
  const pruned: string[] = [];
  const prober = createProber({
    catalogue,
    book,
    check: async () => ({ ok: false, status: 500, latencyMs: 1, reason: "down" }),
    prune: async (label) => (pruned.push(label), "0xabc"),
    pruneOnchain: true,
    log: () => {},
  });
  for (let i = 0; i < 3; i++) await prober.runOnce();
  assert.deepEqual(pruned, ["a"]);
});

test("ENS reliability records are written in batches, not on every probe", async () => {
  const book = new ProbeBook();
  const catalogue = new Catalogue({ seed: () => [seller("a"), seller("b")], resolve: async (ens) => ({ seller: seller(ens.split(".")[0]!, { ens }), resolver: "0x1" }), book });
  let t = new Date("2026-12-05T00:00:00.000Z").getTime();
  const writes: { label: string; records: Record<string, string> }[] = [];
  const prober = createProber({
    catalogue,
    book,
    now: () => new Date(t),
    check: async () => ({ ok: true, status: 402, latencyMs: 1, reason: "ok" }),
    writeRecords: async (label, records) => (writes.push({ label, records }), "0xtx"),
    ensWriteEveryMs: 3_600_000,
    log: () => {},
  });
  await prober.runOnce();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0]!.records, { "ix.probes": "1", "ix.success": "1", "ix.last-ok": "2026-12-05T00:00:00.000Z" });
  t += 10 * 60_000;
  await prober.runOnce();
  assert.equal(writes.length, 2, "no second write within the hour");
  t += 60 * 60_000;
  await prober.runOnce();
  assert.equal(writes.length, 4);
  assert.equal(writes[2]!.records["ix.probes"], "3");
});

test("paid probes run at most once a day, only for cheap HBAR sellers, only when enabled", async () => {
  const book = new ProbeBook();
  const catalogue = new Catalogue({
    seed: () => [seller("cheap"), seller("dear", { price: "50000000" }), seller("usdc", { asset: "0.0.429274", price: "10000" })],
    book,
  });
  let t = new Date("2026-12-05T00:00:00.000Z").getTime();
  const bought: string[] = [];
  const prober = createProber({
    catalogue,
    book,
    now: () => new Date(t),
    paidProbes: true,
    check: async () => ({ ok: true, status: 402, latencyMs: 1, reason: "ok" }),
    buy: async (s) => (bought.push(s.name), { ok: true, status: 200, body: { price: 1 }, txId: "0.0.1@1.1", amount: s.price, asset: s.asset, payTo: s.payTo, latencyMs: 3, attempts: 2 }),
    log: () => {},
  });
  await prober.runOnce();
  t += 3_600_000;
  await prober.runOnce();
  assert.deepEqual(bought, ["cheap"]);
  t += 24 * 3_600_000;
  await prober.runOnce();
  assert.deepEqual(bought, ["cheap", "cheap"]);
  assert.deepEqual(book.get("cheap.interchange.eth")!.paid!.schema, ["price"]);
});
