import { test } from "node:test";
import assert from "node:assert/strict";
import type { LedgerLine } from "@ix/shared";
import type { MirrorTx, TopicMessage } from "./mirror.ts";
import { costLine, lossLine, revenueLine } from "./lines.ts";
import { classifyUnrecorded, formatAmount, ledgerView, onChain, reconcile } from "./reconcile.ts";

const US = "0.0.11735107";
const FAC = "0.0.7162784";
const BUYER = "0.0.11749423";
const SELLER = "0.0.11695211";

/** An x402 HBAR payment: the facilitator submits and pays the fee. */
function x402(txId: string, ts: string, from: string, to: string, amount: number): MirrorTx {
  return {
    transaction_id: txId, consensus_timestamp: ts, name: "CRYPTOTRANSFER", result: "SUCCESS", charged_tx_fee: 450122, nonce: 0,
    transfers: [
      { account: "0.0.802", amount: 450122 },
      { account: FAC, amount: -450122 },
      { account: to, amount },
      { account: from, amount: -amount },
    ],
    token_transfers: [],
  };
}

const rows: MirrorTx[] = [
  // faucet funding from the treasury
  { transaction_id: "0.0.2-1796419686-408916163", consensus_timestamp: "1796419690.721280104", name: "CRYPTOTRANSFER", result: "SUCCESS", charged_tx_fee: 0, transfers: [{ account: "0.0.2", amount: -100000000000 }, { account: US, amount: 100000000000 }] },
  // our own topic creation
  { transaction_id: `${US}-1796490167-110715986`, consensus_timestamp: "1796490175.135879150", name: "CONSENSUSCREATETOPIC", result: "SUCCESS", charged_tx_fee: 45012265, entity_id: "0.0.11748897", transfers: [{ account: "0.0.802", amount: 45012265 }, { account: US, amount: -45012265 }] },
  // buyer pays us, then we pay the seller (own-test buyer)
  x402(`${FAC}-1796493356-329600823`, "1796493371.273269518", BUYER, US, 1050000),
  x402(`${FAC}-1796493361-126524389`, "1796493367.249472922", US, SELLER, 1000000),
  // an outside buyer
  x402(`${FAC}-1796493400-000000001`, "1796493405.000000001", "0.0.5555", US, 2100000),
  x402(`${FAC}-1796493401-000000001`, "1796493406.000000001", US, "0.0.11727205", 2000000),
  // a USDC payment out, then a loss for the same order
  {
    transaction_id: "0.0.9185802-1796493500-000000001", consensus_timestamp: "1796493505.000000001", name: "CRYPTOTRANSFER", result: "SUCCESS", charged_tx_fee: 900000,
    transfers: [{ account: "0.0.802", amount: 900000 }, { account: "0.0.9185802", amount: -900000 }],
    token_transfers: [{ token_id: "0.0.429274", account: US, amount: -10000 }, { token_id: "0.0.429274", account: "0.0.11735733", amount: 10000 }],
  },
  // a facilitator-submitted payment into our account that nobody recorded
  x402("0.0.9185802-1796493600-000000001", "1796493605.000000001", "0.0.6666", US, 3000000),
  // an HCS message we paid for
  { transaction_id: `${US}-1796493700-000000001`, consensus_timestamp: "1796493702.000000001", name: "CONSENSUSSUBMITMESSAGE", result: "SUCCESS", charged_tx_fee: 80000, transfers: [{ account: "0.0.802", amount: 80000 }, { account: US, amount: -80000 }] },
];

const at = (iso: string) => ({ ts: iso });
const lines: LedgerLine[] = [
  revenueLine({ txId: `${FAC}@1796493356.329600823`, counterparty: BUYER, amount: 1050000, asset: "HBAR", orderId: "a", ...at("2026-12-05T18:00:00Z") }, "own-test"),
  costLine({ txId: `${FAC}@1796493361.126524389`, counterparty: SELLER, amount: 1000000, asset: "HBAR", orderId: "a" }),
  revenueLine({ txId: `${FAC}@1796493400.1`, counterparty: "0.0.5555", amount: 2100000, asset: "HBAR", orderId: "b" }, "outside"),
  costLine({ txId: `${FAC}@1796493401.000000001`, counterparty: "0.0.11727205", amount: 2000000, asset: "HBAR", orderId: "b" }),
  costLine({ txId: "0.0.9185802@1796493500.000000001", counterparty: "0.0.11735733", amount: 10000, asset: "0.0.429274", orderId: "c" }),
  lossLine({ txId: "0.0.9185802@1796493500.000000001", counterparty: "0.0.11735733", amount: 10000, asset: "0.0.429274", orderId: "c" }),
  // wrong amount
  costLine({ txId: `${FAC}@1796493361.126524389`, counterparty: SELLER, amount: 999, asset: "HBAR", orderId: "a" }),
  // no such transfer
  revenueLine({ txId: `${FAC}@1796400000.000000001`, counterparty: "0.0.7777", amount: 5, asset: "HBAR", orderId: "z" }, "outside"),
];

let seq = 0;
const msg = (body: unknown, ts = `1796494000.${String(++seq).padStart(9, "0")}`): TopicMessage => ({
  sequence_number: seq,
  consensus_timestamp: ts,
  message: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)).toString("base64"),
});

test("onChain nets fees out and ignores system accounts", () => {
  const txs = onChain(US, rows);
  const rev = txs.get(`${FAC}-1796493356-329600823`)!;
  assert.deepEqual(rev.ours, { HBAR: 1050000n });
  assert.deepEqual(rev.others, { [BUYER]: { HBAR: -1050000n } });
  assert.equal(rev.payer, FAC);
  const topic = txs.get(`${US}-1796490167-110715986`)!;
  assert.deepEqual(topic.ours, {});
  assert.equal(topic.fee, 45012265n);
  assert.equal(classifyUnrecorded(US, topic)!.kind, "consensuscreatetopic");
  assert.equal(classifyUnrecorded(US, txs.get("0.0.2-1796419686-408916163")!)!.kind, "transfer-in");
  assert.equal(classifyUnrecorded(US, txs.get("0.0.9185802-1796493600-000000001")!), null);
});

test("a contract call that turns our HBAR into a token is listed as a swap, not a trade", () => {
  const swap: MirrorTx[] = [
    {
      transaction_id: `${US}-1796500000-000000001`, consensus_timestamp: "1796500002.000000001", name: "CONTRACTCALL", result: "SUCCESS", charged_tx_fee: 50000000, nonce: 0, entity_id: "0.0.1414040",
      transfers: [{ account: "0.0.802", amount: 50000000 }, { account: US, amount: -350000000 }, { account: "0.0.1414040", amount: 300000000 }],
    },
    {
      transaction_id: `${US}-1796500000-000000001`, consensus_timestamp: "1796500002.000000002", name: "CRYPTOTRANSFER", result: "SUCCESS", charged_tx_fee: 0, nonce: 1,
      token_transfers: [{ token_id: "0.0.429274", account: "0.0.11736691", amount: -130000 }, { token_id: "0.0.429274", account: US, amount: 130000 }],
    },
  ];
  const tx = onChain(US, swap).get(`${US}-1796500000-000000001`)!;
  const c = classifyUnrecorded(US, tx)!;
  assert.equal(c.kind, "swap");
  assert.match(c.note!, /3 HBAR for 0\.13 USDC; not revenue or cost/);
  const books = reconcile({ account: US, topic: "0.0.11748897", transactions: swap, messages: [] });
  assert.equal(books.other[0]!.kind, "swap");
  assert.equal(books.mismatches.length, 0);
  assert.equal(books.summary.costs.HBAR!.amount, "0");
  assert.equal(books.summary.costs["0.0.429274"]!.amount, "0");
});

test("reconcile matches lines by tx id and flags every mismatch", () => {
  seq = 0;
  const messages = [...lines.map((l) => msg(l)), msg("not json"), msg(lines[2])];
  const books = reconcile({ account: US, topic: "0.0.11748897", transactions: rows, messages, now: new Date("2026-12-06T00:00:00Z") });
  const status = books.lines.map((l) => l.status);
  assert.deepEqual(status, ["matched", "matched", "matched", "matched", "matched", "matched", "duplicate", "missing", "duplicate"]);

  // own-test is volume, not revenue; the LOSS supersedes its COST
  assert.equal(books.summary.revenueOutside.HBAR!.amount, "2100000");
  assert.equal(books.summary.ownTestVolume.HBAR!.amount, "1050000");
  assert.equal(books.summary.revenueArranged.HBAR!.amount, "0");
  assert.equal(books.summary.costs.HBAR!.amount, "3000000");
  assert.equal(books.summary.costs["0.0.429274"]!.amount, "0");
  assert.equal(books.summary.losses["0.0.429274"]!.amount, "10000");
  assert.equal(books.summary.fees.HBAR!.amount, String(45012265 + 80000));
  assert.equal(books.summary.feeBreakdown.setupAndOther.HBAR!.amount, "45012265");
  assert.equal(books.summary.feeBreakdown.hcsMessages.HBAR!.amount, "80000");
  assert.equal(books.summary.feeBreakdown.trades.HBAR!.amount, "0");
  assert.equal(books.summary.net.HBAR!.amount, String(2100000 - 3000000 - 45012265 - 80000));
  assert.equal(books.summary.net["0.0.429274"]!.value, "-0.01");
  assert.equal(books.summary.outsideCounterparties, 1);
  assert.equal(books.summary.upstreamSellersPaid, 3);
  assert.equal(books.invalidMessages, 1);

  // links use consensus timestamps of the money transfer
  assert.equal(books.lines[0]!.hashscan, "https://hashscan.io/testnet/transaction/1796493371.273269518");
  assert.equal(books.lines[0]!.hcs.sequenceNumber, 1);

  const kinds = books.mismatches.map((m) => `${m.kind} ${m.txId}`);
  assert.ok(kinds.includes("missing 0.0.7162784@1796400000.000000001"));
  assert.ok(kinds.includes("unrecorded 0.0.9185802-1796493600-000000001"));
  assert.ok(kinds.some((k) => k.startsWith("duplicate")));
  assert.equal(books.other.map((o) => o.kind).sort().join(","), "consensuscreatetopic,transfer-in");
  assert.equal(books.other.find((o) => o.kind === "consensuscreatetopic")!.counterparty, "0.0.11748897");
  assert.equal(books.hcsMessages.count, 1);
});

test("a line whose transfer differs is flagged; a fresh line is pending", () => {
  seq = 0;
  const wrongPayee = costLine({ txId: `${FAC}@1796493361.126524389`, counterparty: "0.0.9999", amount: 1000000, asset: "HBAR", orderId: "a" });
  const wrongAmount = revenueLine({ txId: `${FAC}@1796493356.329600823`, counterparty: BUYER, amount: 1, asset: "HBAR", orderId: "a" }, "own-test");
  const fresh = revenueLine({ txId: `${FAC}@1796499999.000000001`, counterparty: "0.0.5", amount: 1, asset: "HBAR", orderId: "f" }, "outside");
  const now = new Date(1796494100 * 1000);
  const books = reconcile({ account: US, topic: "t", transactions: rows, messages: [msg(wrongPayee), msg(wrongAmount), msg(fresh)], now });
  assert.deepEqual(books.lines.map((l) => l.status), ["counterparty-mismatch", "amount-mismatch", "pending"]);
  assert.match(books.lines[0]!.detail!, /moved by 0\.0\.11695211/);
  assert.equal(books.summary.pending, 1);
});

test("amounts format with the asset's decimals", () => {
  assert.equal(formatAmount("HBAR", 1050000n), "0.0105");
  assert.equal(formatAmount("HBAR", -100000000n), "-1");
  assert.equal(formatAmount("0.0.429274", 20000000n), "20");
  assert.equal(formatAmount("0.0.5449", 7n), "7");
});

test("a small HBAR payment we send to a node is a query fee, not an unrecorded trade", () => {
  const base = { txId: "0.0.1-1-1", consensusTimestamp: "1.1", name: "CRYPTOTRANSFER", result: "SUCCESS", payer: "0.0.1", fee: 194_831n };
  assert.equal(classifyUnrecorded("0.0.1", { ...base, ours: { HBAR: -18n }, others: { "0.0.8": { HBAR: 18n } } })?.kind, "query-fee");
  assert.equal(classifyUnrecorded("0.0.1", { ...base, ours: { HBAR: -18n }, others: {} })?.kind, "query-fee");
  // The same shape to an ordinary account is a payment and needs a ledger line.
  assert.equal(classifyUnrecorded("0.0.1", { ...base, ours: { HBAR: -18n }, others: { "0.0.5000": { HBAR: 18n } } }), null);
});

test("an outside line from a payer now listed as own-test counts as own-test and keeps its HCS label", () => {
  seq = 0;
  const messages = lines.slice(0, 4).map((l) => msg(l));
  const relabel = (payer: string): "own-test" | "outside" => (payer === "0.0.5555" ? "own-test" : "outside");
  const books = reconcile({ account: US, topic: "0.0.11748897", transactions: rows, messages, now: new Date("2026-12-06T00:00:00Z"), relabel });
  assert.equal(books.summary.revenueOutside.HBAR!.amount, "0");
  assert.equal(books.summary.ownTestVolume.HBAR!.amount, String(1050000 + 2100000));
  const view = ledgerView(books).lines.find((l) => l.counterparty === "0.0.5555")!;
  assert.equal(view.label, "own-test");
  assert.equal(view.hcsLabel, "outside");
  assert.equal(view.counts, false);
  // Never the other way: an own-test line stays own-test even if the payer is not listed.
  const none = reconcile({ account: US, topic: "0.0.11748897", transactions: rows, messages, now: new Date("2026-12-06T00:00:00Z"), relabel: () => "outside" });
  assert.equal(none.summary.ownTestVolume.HBAR!.amount, "1050000");
});
