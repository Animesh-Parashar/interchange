import { test } from "node:test";
import assert from "node:assert/strict";
import type { MirrorTx } from "./mirror.ts";
import { planBackfill } from "./backfill.ts";
import { createLabeller } from "./labels.ts";

const US = "0.0.11735107";
const FAC = "0.0.7162784";
const OWN = "0.0.11749423";

const x402 = (txId: string, ts: string, from: string, to: string, amount: number): MirrorTx => ({
  transaction_id: txId, consensus_timestamp: ts, name: "CRYPTOTRANSFER", result: "SUCCESS", charged_tx_fee: 450122, nonce: 0,
  transfers: [{ account: "0.0.802", amount: 450122 }, { account: FAC, amount: -450122 }, { account: to, amount }, { account: from, amount: -amount }],
});

const rows: MirrorTx[] = [
  { transaction_id: `${US}-1796493002-716440852`, consensus_timestamp: "1796493007.315047104", name: "CRYPTOCREATEACCOUNT", result: "SUCCESS", charged_tx_fee: 112530664, transfers: [{ account: "0.0.802", amount: 112530664 }, { account: US, amount: -412530664 }, { account: OWN, amount: 300000000 }] },
  x402(`${FAC}-1796493037-227795920`, "1796493047.035003104", OWN, US, 1050000),
  x402(`${FAC}-1796493051-848862192`, "1796493061.129394924", US, "0.0.11695211", 1000000),
  x402(`${FAC}-1796493356-329600823`, "1796493371.273269518", OWN, US, 1050000),
  x402(`${FAC}-1796493361-126524389`, "1796493367.249472922", US, "0.0.11695211", 1000000),
  x402(`0.0.9185802-1796493065-184344095`, "1796493071.329421447", US, "0.0.11727205", 1000000),
];

test("backfill turns past payments into labelled lines and pairs an upstream leg with its buyer", () => {
  const labeller = createLabeller({ ownTest: [OWN], arranged: [] });
  const plan = planBackfill({ account: US, transactions: rows, recordedTxIds: [`${FAC}@1796493051.848862192`], labeller });
  assert.deepEqual(plan.skipped, []);
  const got = plan.lines.map((l) => [l.type, l.txId, l.label, l.counterparty, l.amount, l.orderId]);
  assert.deepEqual(got, [
    ["REV", `${FAC}@1796493037.227795920`, "own-test", OWN, "1050000", `bf-${FAC}-1796493037-227795920`],
    ["COST", `0.0.9185802@1796493065.184344095`, "outside", "0.0.11727205", "1000000", "bf-0.0.9185802-1796493065-184344095"],
    ["COST", `${FAC}@1796493361.126524389`, "outside", "0.0.11695211", "1000000", `bf-${FAC}-1796493356-329600823`],
    ["REV", `${FAC}@1796493356.329600823`, "own-test", OWN, "1050000", `bf-${FAC}-1796493356-329600823`],
  ]);
  assert.equal(plan.lines[0]!.ts, new Date(1796493047035).toISOString());
});
