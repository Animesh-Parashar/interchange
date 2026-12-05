import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Decision, Seller, TapeEntry } from "@ix/shared";
import type { BuyOptions, BuyResult, PaymentSigner } from "@ix/payout";
import { SpendCaps } from "@ix/payout";
import { staticTreasury } from "@ix/router";
import { createApp } from "./app.ts";
import { catalogueView, createRouterRuntime, packRoute } from "./pack.ts";

const seller = (label: string, category: Seller["category"], price: string, repo: string): Seller => ({
  ens: `${label}.ix-test.eth`,
  name: label,
  endpoint: `https://${label}.example.com/x`,
  method: "GET",
  price,
  asset: "HBAR",
  payTo: "0.0.111",
  category,
  reliability: { probes: 4, success: 1, lastOk: new Date().toISOString(), consecutiveFails: 0 },
  status: "live",
  repo,
  own: false,
});

const seed = [
  seller("sig", "price-signal", "1000000", "https://github.com/team-a/x"),
  seller("sig-b", "price-signal", "1000000", "https://github.com/team-d/x"),
  seller("risk", "risk", "10000000", "https://github.com/team-b/x"),
  seller("pool", "pool-health", "50000000", "https://github.com/team-c/x"),
];

async function setup(buyFn: (s: Seller) => BuyResult) {
  const { createPaywall } = await import("@ix/payin");
  let settled = 0;
  const paywall = createPaywall({
    payTo: "0.0.5000",
    onSettled: (s) => void settledOrders.push(s.orderId),
    facilitators: [
      {
        getSupported: async () => ({
          kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }],
          extensions: [],
          signers: {},
        }),
        verify: async () => ({ isValid: true, payer: "0.0.6000" }),
        settle: async () => (settled++, { success: true, transaction: "0.0.6000@1700000000.000000001", network: "hedera:testnet", payer: "0.0.6000" }),
      },
    ],
  });
  const tape: TapeEntry[] = [];
  const decisions: Decision[] = [];
  const upstream: string[] = [];
  const settledOrders: string[] = [];
  const caps = { HBAR: { perCall: 100_000_000n, perSellerDay: 500_000_000n, daily: 2_000_000_000n } };
  const buyOptions: BuyOptions = { signer: {} as PaymentSigner, caps: new SpendCaps(caps) };
  const rt = createRouterRuntime({
    seed: () => seed,
    treasury: staticTreasury({ hbar: 900n * 100_000_000n, hbarUsd: 0.05 }),
    buyOptions,
    caps,
    tape,
    onDecision: (d) => void decisions.push(d),
    env: { MARGIN_BPS_MIN: "500", MARGIN_BPS_MAX: "2500" },
    buyFn: async (s) => buyFn(s),
    probeBookPath: null,
    categoriesPath: join(tmpdir(), `ix-categories-${process.pid}-none.json`),
  });
  const app = createApp({
    sellers: () => rt.catalogue.sellers(),
    catalogue: () => catalogueView(rt),
    pack: (pw) =>
      packRoute(rt, pw, { tape, onDecision: (d) => void decisions.push(d), onUpstream: (id) => void upstream.push(id), buyOptions }),
    tape: () => tape,
    paywall,
  });
  return { app, tape, decisions, upstream, settledOrders, settledCount: () => settled };
}

const delivered = (s: Seller): BuyResult => ({
  ok: true,
  status: 200,
  body: { from: s.name },
  txId: `0.0.5000@1700000001.${s.name.length}`,
  amount: s.price,
  asset: "HBAR",
  payTo: s.payTo,
  latencyMs: 3,
  attempts: 2,
});

async function payAndPost(app: ReturnType<typeof createApp>, body: unknown) {
  const { encodePaymentSignatureHeader, decodePaymentRequiredHeader } = await import("@x402/core/http");
  const init = { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } };
  const first = await app.request("/pack/pretrade", init);
  assert.equal(first.status, 402);
  const required = decodePaymentRequiredHeader(first.headers.get("PAYMENT-REQUIRED")!);
  const sig = encodePaymentSignatureHeader({
    x402Version: 2,
    resource: required.resource,
    accepted: required.accepts[0]!,
    payload: { transaction: "dGVzdA==" },
  });
  const res = await app.request("/pack/pretrade", { ...init, headers: { ...init.headers, "PAYMENT-SIGNATURE": sig } });
  return { required, res };
}

test("POST /pack/pretrade quotes cost plus margin in HBAR and returns three parts under one orderId", async () => {
  const { app, tape, decisions, upstream, settledOrders, settledCount } = await setup(delivered);
  const { required, res } = await payAndPost(app, { pair: "HBAR-USDC" });
  // 0.01 + 0.1 + 0.5 HBAR = 61_000_000 tinybar, plus 5%
  assert.equal(required.accepts[0]!.amount, "64050000");
  assert.equal(required.accepts[0]!.asset, "0.0.0");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { orderId: string; parts: { category: string; seller: string; txId: string }[]; margin: { bps: number } };
  assert.deepEqual(body.parts.map((p) => p.category), ["price-signal", "risk", "pool-health"]);
  assert.equal(body.margin.bps, 500);
  assert.equal(settledCount(), 1);
  assert.equal(tape.length, 3);
  assert.ok(tape.every((t) => t.orderId === body.orderId));
  assert.deepEqual(decisions.map((d) => d.type), ["ROUTE", "ROUTE", "ROUTE", "PRICE"]);
  assert.ok(decisions.every((d) => d.orderId === body.orderId));
  // The buyer leg settles under the same order id as the three upstream legs.
  assert.deepEqual(settledOrders, [body.orderId]);
  assert.deepEqual(upstream, [body.orderId, body.orderId, body.orderId]);
});

test("a part that fails twice leaves the buyer uncharged", async () => {
  const { app, settledCount } = await setup((s) =>
    s.category === "price-signal" ? { ...delivered(s), ok: false, status: 500, body: null, txId: undefined, amount: "0" } : delivered(s),
  );
  const { res } = await payAndPost(app, {});
  assert.equal(res.status, 502);
  const body = (await res.json()) as { charged: boolean; detail: { failures: unknown[] } };
  assert.equal(body.charged, false);
  assert.equal(body.detail.failures.length, 2);
  assert.equal(settledCount(), 0);
});

test("bad pair is rejected before any payment", async () => {
  const { app } = await setup(delivered);
  const res = await app.request("/pack/pretrade", { method: "POST", body: JSON.stringify({ pair: "BTC-USD" }) });
  assert.equal(res.status, 400);
});

test("/catalogue lists sources and teams", async () => {
  const { app } = await setup(delivered);
  const body = (await (await app.request("/catalogue")).json()) as { count: number; sellers: { source: { kind: string }; team: string }[] };
  assert.equal(body.count, 4);
  assert.equal(body.sellers[0]!.source.kind, "seed");
  assert.equal(body.sellers[0]!.team, "gh:team-a");
});
