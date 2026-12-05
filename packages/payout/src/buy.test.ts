import { test } from "node:test";
import assert from "node:assert/strict";
import type { Seller } from "@ix/shared";
import { buy, type BuyOptions } from "./buy.ts";
import { SpendCaps } from "./caps.ts";
import type { MirrorClient, Settlement } from "./mirror.ts";
import type { PaymentSigner } from "./signer.ts";

const seller: Seller = {
  ens: "spread-divergence.interchange.eth",
  name: "Spread",
  endpoint: "https://seller.test/signal?pair=ETH/USD",
  method: "GET",
  price: "1000000",
  asset: "HBAR",
  payTo: "0.0.111",
  category: "price-signal",
  reliability: { probes: 0, success: 0, lastOk: null, consecutiveFails: 0 },
  status: "live",
  own: false,
};

const TX = "0.0.7162784@1796486340.000000001";
const terms = (over: Record<string, unknown> = {}, extensions?: unknown) =>
  Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: seller.endpoint },
      accepts: [{ scheme: "exact", network: "hedera:testnet", amount: "1000000", asset: "0.0.0", payTo: "0.0.111", maxTimeoutSeconds: 120, extra: { feePayer: "0.0.7162784" }, ...over }],
      extensions,
    }),
  ).toString("base64");

const r402 = (h = terms()) => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": h } });
const r200 = (body: unknown, tx = TX) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify({ success: true, transaction: tx, network: "hedera:testnet" })).toString("base64") },
  });

type Step = Response | Error;

function harness(steps: Step[], mirrorStates: Settlement["state"][] = [], opts: { validForMs?: number } = {}) {
  const log: string[] = [];
  const paidHeaders: string[] = [];
  const signCalls: { paymentId?: string }[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    const pay = h["PAYMENT-SIGNATURE"];
    log.push(pay ? "fetch:paid" : "fetch");
    if (pay) paidHeaders.push(pay);
    const s = steps.shift();
    if (!s) throw new Error("unexpected fetch");
    if (s instanceof Error) throw s;
    return s;
  }) as typeof fetch;
  const mirror: MirrorClient = {
    async settlement(txId) {
      log.push(`mirror:${txId}`);
      const st = mirrorStates.shift() ?? "pending";
      return st === "settled" ? { state: "settled", consensusTimestamp: "1.2" } : st === "failed" ? { state: "failed", result: "X" } : st === "mismatch" ? { state: "mismatch", detail: "" } : { state: "pending" };
    },
  };
  const signer: PaymentSigner = {
    account: "0.0.999",
    async sign(_info, _i, _r, o) {
      signCalls.push(o);
      log.push("sign");
      return { headers: { "PAYMENT-SIGNATURE": `sig-${signCalls.length}` }, txId: TX, validUntilMs: Date.now() + (opts.validForMs ?? 60_000), paymentId: o.paymentId };
    },
  };
  const caps = new SpendCaps({ HBAR: { perCall: 100_000_000n, perSellerDay: 500_000_000n, daily: 2_000_000_000n } });
  const o: BuyOptions = { signer, caps, mirror, fetch: fetchFn, mirrorWait: { timeoutMs: 0, intervalMs: 1 } };
  return { log, paidHeaders, signCalls, caps, o };
}

test("pays once and returns body, tx id and amount", async () => {
  const h = harness([r402(terms({}, { "payment-identifier": { info: { required: false } } })), r200({ signal: 12 })]);
  const r = await buy(seller, {}, h.o);
  assert.equal(r.ok, true);
  assert.deepEqual(r.body, { signal: 12 });
  assert.equal(r.txId, TX);
  assert.equal(r.amount, "1000000");
  assert.equal(r.asset, "HBAR");
  assert.equal(r.payTo, "0.0.111");
  assert.deepEqual(h.log, ["fetch", "sign", "fetch:paid"]);
  assert.match(h.signCalls[0]!.paymentId ?? "", /^ix_[0-9a-f]{32}$/, "payment-identifier used when declared");
  assert.equal((await h.caps.spent(seller.ens, "HBAR")).seller, 1_000_000n);
});

test("no payment-identifier when the seller does not declare it", async () => {
  const h = harness([r402(), r200({})]);
  await buy(seller, {}, h.o);
  assert.equal(h.signCalls[0]!.paymentId, undefined);
});

test("refuses a price above the catalogue without signing", async () => {
  const h = harness([r402(terms({ amount: "2000000" }))]);
  const r = await buy(seller, {}, h.o);
  assert.equal(r.ok, false);
  assert.match(r.refused ?? "", /price above catalogue/);
  assert.deepEqual(h.log, ["fetch"]);
  assert.equal(r.amount, "0");
});

test("refuses a different payTo without signing", async () => {
  const h = harness([r402(terms({ payTo: "0.0.666" }))]);
  const r = await buy(seller, {}, h.o);
  assert.match(r.refused ?? "", /payTo mismatch/);
  assert.deepEqual(h.log, ["fetch"]);
});

test("refuses when a spend cap would be exceeded", async () => {
  const h = harness([r402()]);
  const tight = { ...h.o, caps: new SpendCaps({ HBAR: { perCall: 999_999n, perSellerDay: 10n ** 9n, daily: 10n ** 9n } }) };
  const r = await buy(seller, {}, tight);
  assert.match(r.refused ?? "", /per-call cap/);
  assert.deepEqual(h.log, ["fetch"]);
});

test("free answers pass through with nothing paid", async () => {
  const h = harness([new Response('{"ok":1}', { status: 200 })]);
  const r = await buy(seller, {}, h.o);
  assert.equal(r.ok, true);
  assert.equal(r.amount, "0");
  assert.equal(r.txId, undefined);
});

test("checks the mirror before a retry; if settled, re-sends the same payment", async () => {
  const h = harness([r402(), new Response("oops", { status: 503 }), r200({ late: true })], ["settled"]);
  const r = await buy(seller, {}, h.o);
  assert.equal(r.ok, true);
  assert.deepEqual(h.log, ["fetch", "sign", "fetch:paid", `mirror:${TX}`, "fetch:paid"]);
  assert.deepEqual(h.paidHeaders, ["sig-1", "sig-1"], "same payment, not a new one");
  assert.equal(h.signCalls.length, 1);
});

test("a network error with the payment still pending and valid retries the same payment", async () => {
  const h = harness([r402(), new Error("socket hang up"), r200({})], ["pending"]);
  const r = await buy(seller, {}, h.o);
  assert.equal(r.ok, true);
  assert.deepEqual(h.paidHeaders, ["sig-1", "sig-1"]);
  assert.equal(h.signCalls.length, 1);
});

test("an expired unsettled payment is not retried and its reservation is released", async () => {
  const h = harness([r402(), new Response("", { status: 503 })], ["pending"], { validForMs: -60_000 });
  const r = await buy(seller, {}, h.o);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /payment pending/);
  assert.deepEqual(h.log, ["fetch", "sign", "fetch:paid", `mirror:${TX}`]);
  assert.equal((await h.caps.spent(seller.ens, "HBAR")).seller, 0n);
});

test("a 4xx after payment is not retried; a settled payment is reported with its tx id", async () => {
  const h = harness([r402(), new Response('{"error":"bad"}', { status: 400 })], ["settled"]);
  const r = await buy(seller, {}, h.o);
  assert.equal(r.ok, false);
  assert.equal(r.txId, TX);
  assert.match(r.error ?? "", /settled .* without delivery/);
  assert.equal(r.amount, "1000000");
  assert.equal(h.log.filter((l) => l === "fetch:paid").length, 1);
  assert.equal((await h.caps.spent(seller.ens, "HBAR")).seller, 1_000_000n, "settled spend stays counted");
});

test("retries stop at the limit", async () => {
  const h = harness([r402(), new Response("", { status: 503 }), new Response("", { status: 503 })], ["settled", "settled"]);
  const r = await buy(seller, {}, { ...h.o, retries: 1 });
  assert.equal(r.ok, false);
  assert.equal(h.log.filter((l) => l === "fetch:paid").length, 2);
  assert.equal(h.signCalls.length, 1);
});

test("adapters refuse malformed requests before anything is fetched", async () => {
  const h = harness([]);
  const naysayer = { ...seller, ens: "naysayer.interchange.eth", name: "Naysayer", method: "POST" as const };
  const r = await buy(naysayer, { body: {} }, h.o);
  assert.match(r.refused ?? "", /intent/);
  assert.deepEqual(h.log, []);
});

test("POST adapters send the JSON body", async () => {
  let sent: RequestInit | undefined;
  const h = harness([]);
  const fetchFn = (async (_u: unknown, init?: RequestInit) => {
    sent = init;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const naysayer = { ...seller, ens: "naysayer.interchange.eth", name: "Naysayer", method: "POST" as const };
  await buy(naysayer, { body: { kind: "SWAP_EXACT_IN", amountIn: "1" } }, { ...h.o, fetch: fetchFn });
  assert.equal(sent?.method, "POST");
  const body = JSON.parse(String(sent?.body));
  assert.equal(body.intent.kind, "SWAP_EXACT_IN");
  assert.equal(typeof body.intent.deadline, "number");
});
