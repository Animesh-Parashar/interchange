import { test } from "node:test";
import assert from "node:assert/strict";
import { Decision, LedgerLine } from "@ix/shared";
import { createLabeller, parseAccountList } from "./labels.ts";
import { MAX_MESSAGE_BYTES, buildDecision, costLine, encodeMessage, lossLine, revenueLine } from "./lines.ts";

test("account lists drop blanks and trailing comments", () => {
  assert.deepEqual(parseAccountList(" 0.0.1, 0xAbC0000000000000000000000000000000000001 ,, # ours"), [
    "0.0.1",
    "0xAbC0000000000000000000000000000000000001",
  ]);
  assert.deepEqual(parseAccountList(undefined), []);
});

test("payers are labelled own-test, arranged or outside, EVM addresses resolved to ids", async () => {
  const evm = "0x00000000000000000000000000000000DeadBeef";
  const l = createLabeller({
    ownTest: ["0.0.11749423", evm],
    arranged: ["0.0.42"],
    resolveEvm: async (a) => (a === evm.toLowerCase() ? "0.0.7016264" : null),
  });
  assert.equal(l.labelFor("0.0.7016264"), "outside"); // not resolved yet
  await l.ready();
  assert.equal(l.labelFor("0.0.11749423"), "own-test");
  assert.equal(l.labelFor("0.0.7016264"), "own-test");
  assert.equal(l.labelFor(evm.toUpperCase().replace("0X", "0x")), "own-test");
  assert.equal(l.labelFor("0.0.42"), "arranged");
  assert.equal(l.labelFor("0.0.5"), "outside");
});

test("an EVM resolver failure leaves the address matching by address only", async () => {
  const evm = "0x1111111111111111111111111111111111111111";
  const l = createLabeller({ ownTest: [evm], arranged: [], resolveEvm: async () => { throw new Error("down"); } });
  await l.ready();
  assert.equal(l.labelFor(evm), "own-test");
});

const move = { txId: "0.0.7162784@1796493356.329600823", counterparty: "0.0.11749423", amount: 1050000n, asset: "0.0.0", orderId: "o1", ts: "2026-12-05T18:00:00.000Z" };

test("ledger lines are v:1, validated and normalise HBAR", () => {
  const rev = revenueLine(move, "own-test");
  assert.deepEqual(LedgerLine.parse(rev), rev);
  assert.equal(rev.type, "REV");
  assert.equal(rev.asset, "HBAR");
  assert.equal(rev.amount, "1050000");
  assert.equal(rev.label, "own-test");
  const cost = costLine({ ...move, counterparty: "0.0.11695211", amount: "1000000", asset: "0.0.429274" });
  assert.equal(cost.type, "COST");
  assert.equal(cost.label, "outside");
  assert.equal(cost.asset, "0.0.429274");
  assert.equal(lossLine(move).type, "LOSS");
});

test("ledger lines refuse bad input", () => {
  assert.throws(() => revenueLine({ ...move, amount: 0 }, "outside"));
  assert.throws(() => revenueLine({ ...move, counterparty: "0xabc" }, "outside"));
  assert.throws(() => revenueLine({ ...move, txId: "nope" }, "outside"));
  assert.throws(() => revenueLine(move, "friend" as never));
});

test("oversized decisions keep the chosen candidate and fit one message", () => {
  const candidates = Array.from({ length: 40 }, (_, i) => ({ ens: `seller-${i}.interchange.eth`, price: "1000000", asset: "HBAR", score: i / 40 }));
  const d = buildDecision({ type: "ROUTE", orderId: "o1", candidates, chosen: "seller-3.interchange.eth", reason: "x".repeat(300) });
  const json = encodeMessage(d);
  assert.ok(Buffer.byteLength(json) <= MAX_MESSAGE_BYTES);
  const back = Decision.parse(JSON.parse(json));
  assert.equal(back.candidates[0]!.ens, "seller-3.interchange.eth");
  assert.equal(back.candidates[1]!.ens, "seller-39.interchange.eth");
  assert.ok(back.candidates.length < 40);
});
