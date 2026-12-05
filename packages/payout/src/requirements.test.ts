import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePaymentRequired, selectRequirement, declaresPaymentIdentifier } from "./requirements.ts";

const NET = "hedera:testnet";
const seller = { price: "1000000", asset: "HBAR", payTo: "0.0.111" };
const accept = (over: Record<string, unknown> = {}) => ({
  scheme: "exact",
  network: NET,
  amount: "1000000",
  asset: "0.0.0",
  payTo: "0.0.111",
  maxTimeoutSeconds: 120,
  extra: { feePayer: "0.0.7162784" },
  ...over,
});
const v2 = (accepts: unknown[], extensions?: unknown) => {
  const h = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "x" }, accepts, extensions })).toString("base64");
  return parsePaymentRequired((n) => (n === "PAYMENT-REQUIRED" ? h : null), {})!;
};

test("reads v2 terms from the PAYMENT-REQUIRED header", () => {
  const info = v2([accept()], { "payment-identifier": { info: { required: false } } });
  assert.equal(info.x402Version, 2);
  assert.equal(info.accepts[0]!.amount, "1000000");
  assert.ok(declaresPaymentIdentifier(info));
});

test("reads v1 terms from the JSON body", () => {
  const body = { x402Version: 1, accepts: [{ ...accept(), amount: undefined, maxAmountRequired: "900000", network: "hedera-testnet" }] };
  const info = parsePaymentRequired(() => null, body)!;
  assert.equal(info.x402Version, 1);
  assert.equal(info.accepts[0]!.amount, "900000");
  assert.equal(info.accepts[0]!.network, NET);
  assert.equal(selectRequirement(info, seller, NET).ok, true);
});

test("no terms -> null", () => {
  assert.equal(parsePaymentRequired(() => null, { error: "nope" }), null);
});

test("accepts the catalogue price or less", () => {
  const sel = selectRequirement(v2([accept({ amount: "900000" })]), seller, NET);
  assert.ok(sel.ok);
});

test("refuses a price above the catalogue", () => {
  const sel = selectRequirement(v2([accept({ amount: "1000001" })]), seller, NET);
  assert.equal(sel.ok, false);
  assert.match((sel as { reason: string }).reason, /price above catalogue/);
});

test("refuses a different payTo", () => {
  const sel = selectRequirement(v2([accept({ payTo: "0.0.999" })]), seller, NET);
  assert.equal(sel.ok, false);
  assert.match((sel as { reason: string }).reason, /payTo mismatch.*0\.0\.999.*0\.0\.111/);
});

test("refuses a different asset or network", () => {
  const usdc = selectRequirement(v2([accept({ asset: "0.0.429274", amount: "10" })]), seller, NET);
  assert.equal(usdc.ok, false);
  assert.match((usdc as { reason: string }).reason, /no exact HBAR option/);
  const main = selectRequirement(v2([accept({ network: "hedera:mainnet" })]), seller, NET);
  assert.equal(main.ok, false);
});

test("skips transferExecutor options and options without a fee payer", () => {
  assert.equal(selectRequirement(v2([accept({ extra: { feePayer: "0.0.1", assetTransferMethod: "transferExecutor" } })]), seller, NET).ok, false);
  assert.equal(selectRequirement(v2([accept({ extra: {} })]), seller, NET).ok, false);
});

test("picks the matching option among several", () => {
  const sel = selectRequirement(v2([accept({ asset: "0.0.429274" }), accept({ amount: "800000" }), accept()]), seller, NET);
  assert.ok(sel.ok);
  assert.equal(sel.index, 1);
});
