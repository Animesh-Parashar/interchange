import { test } from "node:test";
import assert from "node:assert/strict";
import { policyFromEnv, usdcTarget } from "./policy.ts";

test("the USDC target is the larger of pack demand and the operator float", () => {
  assert.deepEqual(usdcTarget(11_500n, 50, 0), { target: 575_000n, basis: "pack demand" });
  assert.deepEqual(usdcTarget(11_500n, 50, 21), { target: 21_000_000n, basis: "operator float" });
  assert.deepEqual(usdcTarget(11_500n, 5000, 21), { target: 57_500_000n, basis: "pack demand" });
});

test("the operator float defaults to none and reads TREASURY_USDC_FLOAT", () => {
  assert.equal(policyFromEnv({}).usdcFloat, 0);
  assert.equal(policyFromEnv({ TREASURY_USDC_FLOAT: "21" }).usdcFloat, 21);
});
