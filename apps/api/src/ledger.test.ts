import { test } from "node:test";
import assert from "node:assert/strict";
import { LedgerLine, type Seller } from "@ix/shared";
import type { Settlement } from "@ix/payin";
import type { BuyResult } from "@ix/payout";
import { HcsWriter, createLabeller, createRecorder, type HcsTransport, type LedgerMirror } from "@ix/ledger";
import { createLedgerWiring } from "./ledger.ts";
import { createApp } from "./app.ts";

function setup() {
  const sent: { topicId: string; line: unknown }[] = [];
  let seq = 0;
  const transport: HcsTransport = {
    prepare: (topicId, message) => ({
      send: async () => {
        sent.push({ topicId, line: JSON.parse(message) });
        return { topicId, sequenceNumber: ++seq, txId: `0.0.1@1.${seq}` };
      },
    }),
  };
  const recorder = createRecorder({ writer: new HcsWriter({ transport }), ledgerTopic: "0.0.10", decisionTopic: "0.0.20" });
  const mirror: LedgerMirror = {
    accountTransactions: async () => [],
    topicMessages: async () => [],
    accountByEvm: async (evm) => (evm === "0x00000000000000000000000000000000000000aa" ? "0.0.11749423" : null),
  };
  const labeller = createLabeller({ ownTest: ["0x00000000000000000000000000000000000000AA"], arranged: ["0.0.42"], resolveEvm: mirror.accountByEvm });
  const w = createLedgerWiring({ account: "0.0.11735107", ledgerTopic: "0.0.10", recorder, labeller, mirror, log: () => {} });
  const lines = () => sent.filter((s) => s.topicId === "0.0.10").map((s) => LedgerLine.parse(s.line));
  return { w, recorder, sent, lines };
}

const settlement = (over: Partial<Settlement> = {}): Settlement => ({
  txId: "0.0.7162784@1796493356.329600823", hashscan: "", payer: "0.0.11749423", payTo: "0.0.11735107", amount: "1050000",
  asset: "HBAR", network: "hedera:testnet", paymentId: "pay_1", orderId: "pay_1", method: "GET", path: "/buy/x", description: "", ...over,
});
const seller = { ens: "spread.interchange.eth", payTo: "0.0.11695211" } as Seller;
const bought = (over: Partial<BuyResult> = {}): BuyResult => ({
  ok: true, status: 200, body: null, txId: "0.0.7162784@1796493361.126524389", amount: "1000000", asset: "HBAR", payTo: "0.0.11695211", latencyMs: 1, attempts: 2, ...over,
});

test("one order: COST for the upstream leg, REV for the buyer leg, both with the order id; own-test resolved from an EVM address", async () => {
  const { w, recorder, lines } = setup();
  w.onUpstream("pay_1", seller, bought());
  w.onSettled(settlement());
  w.onSettled(settlement({ txId: "0.0.7162784@1796493400.000000001", payer: "0.0.5555", orderId: "pay_2" }));
  w.onSettled(settlement({ txId: "0.0.7162784@1796493401.000000001", payer: "0.0.42", orderId: "pay_3" }));
  await new Promise((r) => setTimeout(r, 10));
  await recorder.flush();
  const got = lines().map((l) => [l.type, l.label, l.orderId, l.counterparty]);
  assert.deepEqual(got, [
    ["COST", "outside", "pay_1", "0.0.11695211"],
    ["REV", "own-test", "pay_1", "0.0.11749423"],
    ["REV", "outside", "pay_2", "0.0.5555"],
    ["REV", "arranged", "pay_3", "0.0.42"],
  ]);
});

test("paid upstream with nothing delivered, or a buyer settlement that failed, is a LOSS", async () => {
  const { w, recorder, lines } = setup();
  w.onUpstream("o1", seller, bought({ ok: false, status: 500, settlement: "settled" }));
  w.onUpstream("o2", seller, bought({ txId: "0.0.7162784@1796493500.000000001" }));
  w.onSettleFailed({ ...settlement({ orderId: "o2" }), reason: "tx_failed", payer: null });
  w.onUpstream("o3", seller, bought({ ok: false, status: 0, txId: undefined, amount: "0", refused: "too expensive" }));
  w.onDecision({ type: "ROUTE", orderId: "o2", candidates: [], chosen: seller.ens, reason: "best score" });
  await recorder.flush();
  assert.deepEqual(lines().map((l) => [l.type, l.orderId]), [["LOSS", "o1"], ["COST", "o2"], ["LOSS", "o2"]]);
});

test("GET /ledger serves the rebuilt books, 503 when not configured", async () => {
  const { w } = setup();
  const app = createApp({ sellers: () => [], tape: () => [], ledger: w.books });
  const res = await app.request("/ledger");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { summary: { lines: number }; lines: unknown[]; notes: string[] };
  assert.equal(body.summary.lines, 0);
  assert.ok(body.notes.length > 0);
  assert.equal((await createApp({ sellers: () => [], tape: () => [] }).request("/ledger")).status, 503);
});
