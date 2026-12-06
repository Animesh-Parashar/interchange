import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeEnv } from "./env.ts";

test("placeholders and malformed values are unset; good values are kept without comments", () => {
  const env: Record<string, string | undefined> = {
    HEDERA_ACCOUNT_ID: "0.0.xxxxxxx",
    HEDERA_PRIVATE_KEY: "0x...            # ECDSA hex, never commit",
    HCS_LEDGER_TOPIC: "0.0.11748897",
    SEPOLIA_RPC_URL: "",
    ENS_ROUTER_PRIVATE_KEY: `0x${"a".repeat(64)}   # router key`,
  };
  assert.deepEqual(sanitizeEnv(env).sort(), ["HEDERA_ACCOUNT_ID", "HEDERA_PRIVATE_KEY"]);
  assert.equal(env.HEDERA_ACCOUNT_ID, undefined);
  assert.equal(env.HCS_LEDGER_TOPIC, "0.0.11748897");
  assert.equal(env.SEPOLIA_RPC_URL, undefined);
  assert.equal(env.ENS_ROUTER_PRIVATE_KEY, `0x${"a".repeat(64)}`);
});
