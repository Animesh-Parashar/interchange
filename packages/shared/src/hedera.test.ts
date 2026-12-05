import { test } from "node:test";
import assert from "node:assert/strict";
import { hashscanTx, txIdPayer, txIdToMirror } from "./hedera.ts";

test("transaction ids convert to the mirror form", () => {
  assert.equal(txIdToMirror("0.0.7162784@1796493037.227795920"), "0.0.7162784-1796493037-227795920");
  assert.equal(txIdToMirror("0.0.7162784@1796493037.5"), "0.0.7162784-1796493037-000000005");
  assert.equal(txIdToMirror("0.0.7162784-1796493037-227795920"), "0.0.7162784-1796493037-227795920");
  assert.equal(txIdPayer("0.0.7162784@1796493037.227795920"), "0.0.7162784");
  assert.throws(() => txIdToMirror("nope"));
});

test("hashscan links prefer consensus timestamps", () => {
  assert.equal(hashscanTx("1796493047.035003104"), "https://hashscan.io/testnet/transaction/1796493047.035003104");
  assert.equal(
    hashscanTx("0.0.1@1796493037.227795920", "mainnet"),
    "https://hashscan.io/mainnet/transaction/0.0.1%401796493037.227795920",
  );
});
