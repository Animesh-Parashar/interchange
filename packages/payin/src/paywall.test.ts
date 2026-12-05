import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { PAYMENT_IDENTIFIER } from "@x402/extensions/payment-identifier";
import {
  HEADER_CHARGED,
  HEADER_PAYER,
  HEADER_TX,
  MemoryIdempotencyStore,
  QuoteError,
  createPaywall,
  discovery,
  usdQuotes,
  type Settlement,
  type SettlementFailure,
} from "./index.ts";

const FEE_PAYER = "0.0.7162784";
const PAY_TO = "0.0.5000";
const BUYER = "0.0.6000";

function mockFacilitator(opts: { settleOk?: boolean; verifyOk?: boolean } = {}) {
  const calls = { verify: 0, settle: 0 };
  let n = 0;
  const client: FacilitatorClient = {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: FEE_PAYER } }],
        extensions: [],
        signers: {},
      };
    },
    async verify() {
      calls.verify++;
      return opts.verifyOk === false ? { isValid: false, invalidReason: "invalid_signature" } : { isValid: true, payer: BUYER };
    },
    async settle(_p: PaymentPayload, req: PaymentRequirements) {
      calls.settle++;
      if (opts.settleOk === false) return { success: false, errorReason: "tx_failed", transaction: "", network: req.network };
      n++;
      return { success: true, transaction: `${FEE_PAYER}@1700000000.00000000${n}`, network: req.network, payer: BUYER };
    },
  };
  return { client, calls };
}

function setup(handler: () => Response | Promise<Response>, fac = mockFacilitator(), price = () => ({ amount: "1050000", asset: "HBAR" as const })) {
  const settled: Settlement[] = [];
  const failed: SettlementFailure[] = [];
  let handlerRuns = 0;
  const paywall = createPaywall({
    payTo: PAY_TO,
    facilitators: [fac.client],
    store: new MemoryIdempotencyStore(),
    onSettled: (s) => void settled.push(s),
    onSettleFailed: (f) => void failed.push(f),
  });
  const app = new Hono();
  app.get(
    "/buy/:name",
    paywall.paid({
      route: "GET /buy/:name",
      description: "test purchase",
      price,
      handler: async () => {
        handlerRuns++;
        return handler();
      },
    }),
  );
  return { app, paywall, settled, failed, calls: fac.calls, runs: () => handlerRuns };
}

async function quote(app: Hono, path: string): Promise<PaymentRequired> {
  const res = await app.request(path);
  assert.equal(res.status, 402);
  const header = res.headers.get("PAYMENT-REQUIRED");
  assert.ok(header, "402 carries PAYMENT-REQUIRED");
  return decodePaymentRequiredHeader(header);
}

function pay(required: PaymentRequired, id?: string, accepted = required.accepts[0]!): Record<string, string> {
  const extensions = id
    ? { [PAYMENT_IDENTIFIER]: { ...(required.extensions?.[PAYMENT_IDENTIFIER] as object), info: { required: false, id } } }
    : undefined;
  const payload: PaymentPayload = {
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload: { transaction: Buffer.from("signed-transfer").toString("base64") },
    ...(extensions && { extensions }),
  };
  return { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) };
}

test("unpaid request gets a 402 quote with the dynamic price and fee payer", async () => {
  const { app, runs } = setup(() => Response.json({ ok: true }));
  const required = await quote(app, "/buy/a.ix.eth");
  assert.equal(required.accepts.length, 1);
  const a = required.accepts[0]!;
  assert.equal(a.network, "hedera:testnet");
  assert.equal(a.asset, "0.0.0");
  assert.equal(a.amount, "1050000");
  assert.equal(a.payTo, PAY_TO);
  assert.equal(a.extra?.feePayer, FEE_PAYER);
  assert.ok(required.extensions?.[PAYMENT_IDENTIFIER]);
  assert.equal(runs(), 0);
});

test("usd prices are offered as USDC then HBAR", async () => {
  const { app } = setup(() => Response.json({ ok: true }), mockFacilitator(), () => usdQuotes(0.01, { hbarUsd: 0.2 }) as never);
  const required = await quote(app, "/buy/a.ix.eth");
  assert.deepEqual(
    required.accepts.map((a) => [a.asset, a.amount]),
    [["0.0.429274", "10000"], ["0.0.0", "5000000"]],
  );
});

test("successful handler: payment settles once and the tx id is returned", async () => {
  const { app, settled, calls, runs } = setup(() => Response.json({ data: 42 }));
  const required = await quote(app, "/buy/a.ix.eth");
  const res = await app.request("/buy/a.ix.eth", { headers: pay(required) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: 42 });
  assert.equal(calls.verify, 1);
  assert.equal(calls.settle, 1);
  assert.equal(runs(), 1);
  assert.equal(res.headers.get(HEADER_TX), `${FEE_PAYER}@1700000000.000000001`);
  assert.equal(res.headers.get(HEADER_PAYER), BUYER);
  assert.equal(res.headers.get(HEADER_CHARGED), "true");
  assert.ok(res.headers.get("PAYMENT-RESPONSE"));
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.payer, BUYER);
  assert.equal(settled[0]!.amount, "1050000");
  assert.equal(settled[0]!.asset, "HBAR");
  assert.match(settled[0]!.hashscan, /^https:\/\/hashscan\.io\/testnet\/transaction\//);
});

test("handler throws: verified but never settled, buyer told they were not charged", async () => {
  const { app, settled, calls } = setup(() => {
    throw new Error("seller timed out");
  });
  const required = await quote(app, "/buy/a.ix.eth");
  const res = await app.request("/buy/a.ix.eth", { headers: pay(required) });
  assert.equal(res.status, 502);
  const body = (await res.json()) as { charged: boolean; message: string; detail: string };
  assert.equal(body.charged, false);
  assert.match(body.message, /not charged/);
  assert.equal(body.detail, "seller timed out");
  assert.equal(res.headers.get(HEADER_CHARGED), "false");
  assert.equal(res.headers.get(HEADER_TX), null);
  assert.equal(calls.verify, 1);
  assert.equal(calls.settle, 0);
  assert.equal(settled.length, 0);
});

test("handler returns an error status: not settled", async () => {
  const { app, calls } = setup(() => Response.json({ error: "no seller" }, { status: 503 }));
  const required = await quote(app, "/buy/a.ix.eth");
  const res = await app.request("/buy/a.ix.eth", { headers: pay(required) });
  assert.equal(res.status, 503);
  const body = (await res.json()) as { charged: boolean; detail: unknown };
  assert.equal(body.charged, false);
  assert.deepEqual(body.detail, { error: "no seller" });
  assert.equal(calls.settle, 0);
});

test("invalid payment: handler never runs, nothing settles", async () => {
  const { app, calls, runs } = setup(() => Response.json({ ok: true }), mockFacilitator({ verifyOk: false }));
  const required = await quote(app, "/buy/a.ix.eth");
  const res = await app.request("/buy/a.ix.eth", { headers: pay(required) });
  assert.equal(res.status, 402);
  assert.equal(runs(), 0);
  assert.equal(calls.settle, 0);
});

test("settlement failure after a successful handler is reported and not charged", async () => {
  const { app, settled, failed } = setup(() => Response.json({ ok: true }), mockFacilitator({ settleOk: false }));
  const required = await quote(app, "/buy/a.ix.eth");
  const res = await app.request("/buy/a.ix.eth", { headers: pay(required) });
  assert.equal(res.status, 402);
  const body = (await res.json()) as { charged: boolean };
  assert.equal(body.charged, false);
  assert.equal(settled.length, 0);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.reason, "tx_failed");
});

test("same payment identifier and terms: cached response, settled only once", async () => {
  let n = 0;
  const { app, calls, runs } = setup(() => Response.json({ n: ++n }));
  const required = await quote(app, "/buy/a.ix.eth");
  const id = "pay_0123456789abcdef0123";
  const first = await app.request("/buy/a.ix.eth", { headers: pay(required, id) });
  const second = await app.request("/buy/a.ix.eth", { headers: pay(required, id) });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await first.json(), { n: 1 });
  assert.deepEqual(await second.json(), { n: 1 });
  assert.equal(second.headers.get("X-Idempotent-Replay"), "true");
  assert.equal(second.headers.get(HEADER_TX), first.headers.get(HEADER_TX));
  assert.equal(calls.settle, 1);
  assert.equal(runs(), 1);
});

test("same payment identifier with different terms is rejected with 409", async () => {
  let price = "1000000";
  const { app, calls } = setup(
    () => Response.json({ ok: true }),
    mockFacilitator(),
    () => ({ amount: price, asset: "HBAR" }),
  );
  const id = "pay_aaaaaaaaaaaaaaaaaaaa";
  const r1 = await app.request("/buy/a.ix.eth", { headers: pay(await quote(app, "/buy/a.ix.eth"), id) });
  assert.equal(r1.status, 200);
  price = "2000000";
  const r2 = await app.request("/buy/a.ix.eth", { headers: pay(await quote(app, "/buy/a.ix.eth"), id) });
  assert.equal(r2.status, 409);
  assert.equal(calls.settle, 1);
});

test("failed attempt releases the identifier so the buyer can retry", async () => {
  let fail = true;
  const { app, calls } = setup(() => {
    if (fail) throw new Error("upstream down");
    return Response.json({ ok: true });
  });
  const required = await quote(app, "/buy/a.ix.eth");
  const id = "pay_bbbbbbbbbbbbbbbbbbbb";
  const r1 = await app.request("/buy/a.ix.eth", { headers: pay(required, id) });
  assert.equal(r1.status, 502);
  fail = false;
  const r2 = await app.request("/buy/a.ix.eth", { headers: pay(required, id) });
  assert.equal(r2.status, 200);
  assert.equal(calls.settle, 1);
});

test("concurrent requests with one identifier settle once", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { app, calls } = setup(async () => {
    await gate;
    return Response.json({ ok: true });
  });
  const required = await quote(app, "/buy/a.ix.eth");
  const id = "pay_cccccccccccccccccccc";
  const p1 = app.request("/buy/a.ix.eth", { headers: pay(required, id) });
  await new Promise((r) => setTimeout(r, 20));
  const r2 = await app.request("/buy/a.ix.eth", { headers: pay(required, id) });
  assert.equal(r2.status, 409);
  release();
  assert.equal((await p1).status, 200);
  assert.equal(calls.settle, 1);
});

test("QuoteError refuses before any payment", async () => {
  const { app, calls } = setup(
    () => Response.json({ ok: true }),
    mockFacilitator(),
    () => {
      throw new QuoteError("unknown seller", 404);
    },
  );
  const res = await app.request("/buy/nope.ix.eth");
  assert.equal(res.status, 404);
  assert.equal(calls.verify, 0);
});

test("discovery lists paid routes", () => {
  const { paywall } = setup(() => Response.json({ ok: true }));
  const d = discovery(paywall, "https://ix.example/");
  assert.deepEqual(d.resources, ["https://ix.example/buy/:name"]);
  assert.equal(d.network, "hedera:testnet");
  assert.equal(d.routes[0]!.method, "GET");
  assert.ok(d.extensions.includes(PAYMENT_IDENTIFIER));
});

test("the handler sees one order id that the settlement carries: the payment id, or a generated one", async () => {
  const { orderIdOf } = await import("./index.ts");
  const fac = mockFacilitator();
  const settled: Settlement[] = [];
  const paywall = createPaywall({ payTo: PAY_TO, facilitators: [fac.client], onSettled: (s) => void settled.push(s) });
  const seen: (string | undefined)[] = [];
  const app = new Hono();
  app.get(
    "/buy/:name",
    paywall.paid({
      description: "test purchase",
      price: () => ({ amount: "1050000", asset: "HBAR" }),
      handler: (c) => {
        seen.push(orderIdOf(c));
        return Response.json({ ok: true });
      },
    }),
  );
  const required = await quote(app, "/buy/a.ix.eth");
  await app.request("/buy/a.ix.eth", { headers: pay(required, "pay_0123456789abcdef0123") });
  await app.request("/buy/a.ix.eth", { headers: pay(required) });
  assert.equal(seen[0], "pay_0123456789abcdef0123");
  assert.match(seen[1]!, /^ord_[0-9a-f]{32}$/);
  assert.deepEqual(settled.map((s) => s.orderId), seen);
});
