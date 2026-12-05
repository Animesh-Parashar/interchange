import { test } from "node:test";
import assert from "node:assert/strict";
import { Decision, LedgerLine } from "@ix/shared";
import { HcsWriter, type HcsTransport, type Submitted } from "./writer.ts";
import { createRecorder } from "./recorder.ts";

function fakeTransport(failFirst = 0) {
  const sent: { topicId: string; message: string }[] = [];
  let calls = 0;
  let seq = 0;
  const transport: HcsTransport = {
    prepare(topicId, message) {
      return {
        async send(): Promise<Submitted> {
          calls++;
          if (calls <= failFirst) throw new Error(`busy ${calls}`);
          await new Promise((r) => setTimeout(r, 2));
          sent.push({ topicId, message });
          return { topicId, sequenceNumber: ++seq, txId: `0.0.1@1.${seq}` };
        },
      };
    },
  };
  return { transport, sent, calls: () => calls };
}

const move = { txId: "0.0.7162784@1796493356.329600823", counterparty: "0.0.11749423", amount: "1050000", asset: "HBAR", orderId: "o1" };

test("records go to the right topic in order without the caller waiting", async () => {
  const t = fakeTransport();
  const rec = createRecorder({ writer: new HcsWriter({ transport: t.transport }), ledgerTopic: "0.0.10", decisionTopic: "0.0.20" });
  const p1 = rec.recordRevenue(move, "outside");
  const p2 = rec.recordCost({ ...move, txId: "0.0.7162784@1796493361.126524389", counterparty: "0.0.11695211", amount: "1000000" });
  const p3 = rec.recordDecision({ type: "ROUTE", orderId: "o1", candidates: [], chosen: null, reason: "only seller" });
  assert.equal(t.sent.length, 0); // nothing awaited yet: the request path is not blocked
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.ok(r1.ok && r2.ok && r3.ok);
  assert.deepEqual(t.sent.map((s) => s.topicId), ["0.0.10", "0.0.10", "0.0.20"]);
  assert.equal(LedgerLine.parse(JSON.parse(t.sent[0]!.message)).type, "REV");
  assert.equal(Decision.parse(JSON.parse(t.sent[2]!.message)).reason, "only seller");
});

test("failed submissions are retried, then given up on without throwing", async () => {
  const t = fakeTransport(2);
  const writer = new HcsWriter({ transport: t.transport, sleep: async () => {} });
  const rec = createRecorder({ writer, ledgerTopic: "0.0.10", decisionTopic: "0.0.20" });
  const r = await rec.recordCost({ ...move, counterparty: "0.0.11695211" });
  assert.ok(r.ok);
  assert.equal(t.calls(), 3);

  const dead = fakeTransport(100);
  const w2 = new HcsWriter({ transport: dead.transport, sleep: async () => {}, maxAttempts: 3 });
  const r2 = await createRecorder({ writer: w2, ledgerTopic: "0.0.10", decisionTopic: "0.0.20" }).recordCost(move);
  assert.equal(r2.ok, false);
  assert.equal(w2.failed.length, 1);
});

test("the same line twice is written once; invalid lines are refused, not thrown", async () => {
  const t = fakeTransport();
  const writer = new HcsWriter({ transport: t.transport });
  const rec = createRecorder({ writer, ledgerTopic: "0.0.10", decisionTopic: "0.0.20", log: () => {} });
  const [a, b] = await Promise.all([rec.recordRevenue(move, "outside"), rec.recordRevenue(move, "outside")]);
  assert.ok(a.ok);
  assert.ok(!b.ok && b.skipped);
  const bad = await rec.recordCost({ ...move, amount: "-5" });
  assert.equal(bad.ok, false);
  await rec.flush();
  assert.equal(t.sent.length, 1);
});
