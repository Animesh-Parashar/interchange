import { test } from "node:test";
import assert from "node:assert/strict";
import type { Seller, TapeEntry } from "@ix/shared";
import type { BuyResult } from "@ix/payout";
import { buySignal, demand, extractHbarUsd, runway, signalCandidates } from "./observe.ts";

const USDC = "0.0.429274";
const seller = (label: string, category: Seller["category"], asset: string, price: string, status: Seller["status"] = "live"): Seller => ({
  ens: `${label}.interchange.eth`,
  name: label,
  endpoint: `https://${label}.example/x`,
  method: "GET",
  price,
  asset,
  payTo: "0.0.1",
  category,
  reliability: { probes: 0, success: 0, lastOk: null, consecutiveFails: 0 },
  status,
  own: false,
});

const sellers = [
  seller("naysayer", "risk", USDC, "10000"),
  seller("hubx", "risk", USDC, "8000"),
  seller("vouch-price", "price-signal", USDC, "1500"),
  seller("oracle7", "price-signal", "HBAR", "1000000"),
  seller("darwin-flow", "price-signal", "HBAR", "1000000"),
  seller("morado", "price-signal", "HBAR", "5000000"),
  seller("wader", "pool-health", "HBAR", "50000000"),
  seller("gone", "pool-health", USDC, "1", "pruned"),
  seller("news", "other", USDC, "999999"),
];

test("catalogue demand: preferred seller per category, else the cheapest in each asset", () => {
  const d = demand({ tape: [], sellers, usdc: USDC, expectedOrders: 20, prefer: ["naysayer.interchange.eth"] });
  assert.equal(d.basis, "catalogue");
  // risk: naysayer (preferred, USDC); price-signal: vouch-price 0.0015; pool-health: none in USDC (pruned ignored)
  assert.equal(d.usdcPerOrder, 11_500n);
  assert.deepEqual(d.usdcParts.map((p) => p.ens.split(".")[0]), ["vouch-price", "naysayer"]);
  assert.equal(d.hbarPerOrder, 1_000_000n + 50_000_000n);
  assert.equal(d.pendingUsdc, 230_000n);
});

test("tape demand: average upstream spend per order in the last day, never under the catalogue", () => {
  const now = new Date("2026-12-05T12:00:00Z");
  const t = (orderId: string, side: "buy" | "sell", amount: string, asset: string, ts = "2026-12-05T11:00:00Z"): TapeEntry => ({ ts, orderId, kind: "FILL", side, amount, asset });
  const tape = [
    t("o1", "sell", "76700000", "HBAR"),
    t("o1", "buy", "10000", USDC),
    t("o1", "buy", "51000000", "HBAR"),
    t("o2", "sell", "76700000", "HBAR"),
    t("o2", "buy", "30000", USDC),
    t("o2", "buy", "51000000", "HBAR"),
    t("old", "buy", "9999999", USDC, "2026-12-03T00:00:00Z"),
    t("probe_x", "buy", "9999999", USDC),
  ];
  const d = demand({ tape, sellers, usdc: USDC, expectedOrders: 1, prefer: ["naysayer.interchange.eth"], now });
  assert.equal(d.basis, "tape");
  assert.equal(d.usdcPerOrder, 20_000n);
  assert.equal(d.ordersSeen, 2);
  assert.equal(d.expectedOrders, 2);
  assert.equal(d.pendingUsdc, 40_000n);
});

test("runway in whole orders", () => {
  assert.equal(runway(19_970_000n, 11_500n), 1736);
  assert.equal(runway(-5n, 10n), 0);
  assert.equal(runway(5n, 0n), null);
});

test("reads an HBAR/USD price from a seller's answer", () => {
  assert.equal(extractHbarUsd({ pair: "HBAR-USD", price: 0.0509, change1hPct: -0.12 }), 0.0509);
  assert.equal(extractHbarUsd({ scout: "x", market: { priceUsd: 0.0466, change1hPct: 3 } }), 0.0466);
  assert.equal(extractHbarUsd({ price: 1363.8 }), null);
  assert.equal(extractHbarUsd("0.05"), null);
});

test("signal candidates: HBAR-priced price signals under the cap, preferred first", () => {
  const c = signalCandidates(sellers, ["oracle7"], 2_000_000n).map((s) => s.ens.split(".")[0]);
  assert.deepEqual(c, ["oracle7", "darwin-flow"]);
});

test("buys one signal and moves on when a seller's answer has no price", async () => {
  const bought: string[] = [];
  const result = (body: unknown): BuyResult => ({ ok: true, status: 200, body, amount: "1000000", asset: "HBAR", payTo: "0.0.1", latencyMs: 5, attempts: 2, txId: "0.0.9@1.2" });
  const s = await buySignal({
    sellers,
    prefer: ["darwin-flow", "oracle7"],
    maxTinybar: 2_000_000n,
    buy: async (sel) => (bought.push(sel.ens), result(sel.ens.startsWith("darwin") ? { signal: "up" } : { price: 0.0457 })),
  });
  assert.deepEqual(bought, ["darwin-flow.interchange.eth", "oracle7.interchange.eth"]);
  assert.equal(s?.price, 0.0457);
  assert.equal(s?.ens, "oracle7.interchange.eth");
});
