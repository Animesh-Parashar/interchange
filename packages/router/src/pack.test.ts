import { test } from "node:test";
import assert from "node:assert/strict";
import type { Decision, Seller } from "@ix/shared";
import type { BuyResult } from "@ix/payout";
import { entry, USDC } from "./fixtures.test-helpers.ts";
import { composePack, planPack, PackError } from "./pack.ts";
import type { MarginParams } from "./pricing.ts";
import type { SelectContext } from "./select.ts";

const now = new Date("2026-12-05T12:00:00.000Z");
const ctx: SelectContext = {
  balances: { hbar: 900n * 100_000_000n, tokens: { [USDC]: 20_000_000n }, at: "" },
  hbarUsd: 0.05,
  usdcToken: USDC,
  now,
};
const params: MarginParams = {
  minBps: 500,
  maxBps: 2500,
  lowBalance: 50n * 100_000_000n,
  healthyBalance: 500n * 100_000_000n,
  busyOrdersPerHour: 20,
  feeReserve: 1_000_000n,
  minProfit: 1n,
};
const pricing = { params, input: { hbarBalance: 900n * 100_000_000n, ordersLastHour: 0 } };

const catalogue = [
  entry("sig1", "price-signal", { team: "t-sig1", price: "1000000" }),
  entry("sig2", "price-signal", { team: "t-sig2", price: "1000000", probes: 8, success: 0.75 }),
  entry("risk1", "risk", { team: "t-risk1", price: "10000000" }),
  entry("risk2", "risk", { team: "t-risk2", price: "5000000", probes: 8, success: 0.5 }),
  entry("pool1", "pool-health", { team: "t-pool1", price: "50000000" }),
];

const ok = (s: Seller, n: number): BuyResult => ({
  ok: true,
  status: 200,
  body: { from: s.ens },
  txId: `0.0.1@1796490000.${String(n).padStart(9, "0")}`,
  amount: s.price,
  asset: s.asset,
  payTo: s.payTo,
  latencyMs: 5,
  attempts: 2,
});
const failPaid = (s: Seller): BuyResult => ({
  ok: false,
  status: 500,
  body: null,
  txId: "0.0.1@1796490000.000000999",
  amount: s.price,
  asset: s.asset,
  payTo: s.payTo,
  latencyMs: 5,
  error: "seller answered 500 after payment; payment settled",
  attempts: 3,
});
const failUnpaid = (s: Seller): BuyResult => ({
  ok: false,
  status: 502,
  body: null,
  amount: "0",
  asset: s.asset,
  payTo: s.payTo,
  latencyMs: 5,
  attempts: 1,
});

function plan() {
  const p = planPack("ord_test", catalogue, ctx, pricing, { now });
  assert.ok(p.ok, p.ok ? "" : p.reason);
  return p.plan;
}

test("plan picks one seller per category from different teams and prices cost plus margin", () => {
  const p = plan();
  assert.deepEqual(p.picks.map((x) => x.ens.split(".")[0]), ["sig1", "risk1", "pool1"]);
  assert.equal(p.quote.cost, 61_000_000n);
  assert.equal(p.quote.quote, 64_050_000n);
  assert.deepEqual(p.decisions.map((d) => d.type), ["ROUTE", "ROUTE", "ROUTE", "PRICE"]);
  for (const d of p.decisions) assert.equal(d.orderId, "ord_test");
});

test("a preferred seller wins its category when close enough", () => {
  const p = planPack("o", catalogue, ctx, pricing, { now, prefer: ["risk2.interchange.eth"] });
  assert.ok(p.ok);
  assert.equal(p.plan.picks[1]!.ens, "risk2.interchange.eth");
});

test("plan refuses when a category has no buyable seller", () => {
  const p = planPack("o", catalogue.filter((e) => e.seller.category !== "pool-health"), ctx, pricing, { now });
  assert.equal(p.ok, false);
  assert.equal(!p.ok && p.decision.type, "REFUSE");
});

test("plan refuses an order that would lose money", () => {
  const cheap = [
    entry("a", "price-signal", { team: "a", price: "100000" }),
    entry("b", "risk", { team: "b", price: "100000" }),
    entry("c", "pool-health", { team: "c", price: "100000" }),
  ];
  const p = planPack("o", cheap, ctx, pricing, { now });
  assert.equal(p.ok, false);
  assert.ok(!p.ok && /would lose money/.test(p.decision.reason));
});

test("all three parts bought in parallel", async () => {
  const p = plan();
  let n = 0;
  const seen: string[] = [];
  const r = await composePack({
    plan: p,
    budget: p.quote.quote - params.feeReserve,
    requestFor: () => ({}),
    buy: async (s) => (seen.push(s.ens), ok(s, ++n)),
  });
  assert.equal(seen.length, 3);
  assert.deepEqual(r.parts.map((x) => x.category), ["price-signal", "risk", "pool-health"]);
  assert.equal(r.cost, 61_000_000n);
  assert.equal(r.decisions.length, 0);
});

test("a failed part is substituted once with the next seller of another team", async () => {
  const p = plan();
  const decisions: Decision[] = [];
  const r = await composePack({
    plan: p,
    budget: p.quote.quote - params.feeReserve,
    requestFor: () => ({}),
    onDecision: (d) => void decisions.push(d),
    buy: async (s) => (s.ens.startsWith("sig1") ? failUnpaid(s) : ok(s, 1)),
  });
  const sig = r.parts.find((x) => x.category === "price-signal")!;
  assert.equal(sig.seller, "sig2.interchange.eth");
  assert.equal(sig.substitute, true);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.type, "ROUTE");
  assert.equal(decisions[0]!.chosen, "sig2.interchange.eth");
  assert.match(decisions[0]!.reason, /substitute after sig1/);
});

test("if the substitute fails too the order fails, so the buyer is not charged", async () => {
  const p = plan();
  await assert.rejects(
    composePack({
      plan: p,
      budget: p.quote.quote,
      requestFor: () => ({}),
      buy: async (s) => (s.ens.startsWith("sig") ? failUnpaid(s) : ok(s, 1)),
    }),
    (e: unknown) => e instanceof PackError && /substitute sig2.* failed too/.test(e.message) && e.failures.length === 2,
  );
});

test("a substitute that would push cost over the quote is refused", async () => {
  const p = plan();
  const decisions: Decision[] = [];
  // risk1 takes payment but delivers nothing: its 0.1 HBAR is sunk, so risk2 no longer fits.
  await assert.rejects(
    composePack({
      plan: p,
      budget: 62_000_000n,
      requestFor: () => ({}),
      onDecision: (d) => void decisions.push(d),
      buy: async (s) => (s.ens.startsWith("risk1") ? failPaid(s) : ok(s, 1)),
    }),
    PackError,
  );
  assert.equal(decisions.at(-1)!.type, "REFUSE");
  assert.match(decisions.at(-1)!.reason, /would lose money/);
});

test("no substitute from a fresh team: the order fails with a ROUTE decision saying so", async () => {
  const p = plan();
  const decisions: Decision[] = [];
  await assert.rejects(
    composePack({
      plan: p,
      budget: p.quote.quote,
      requestFor: () => ({}),
      onDecision: (d) => void decisions.push(d),
      buy: async (s) => (s.ens.startsWith("pool1") ? failUnpaid(s) : ok(s, 1)),
    }),
    /no substitute/,
  );
  assert.equal(decisions[0]!.chosen, null);
});

test("swap intent sets a minimum output from the HBAR/USD rate", async () => {
  const { swapIntent, minUsdcOut } = await import("./inputs.ts");
  assert.equal(minUsdcOut(0.05, 100), "49500"); // 1 HBAR at $0.05, 1% slippage
  assert.equal(minUsdcOut(null), "1");
  const intent = swapIntent({ pair: "HBAR-USDC", hbarUsd: 0.0444, slippageBps: 50 });
  assert.equal(intent.minAmountOut, "44178");
  assert.equal(intent.poolFee, 1500);
});
