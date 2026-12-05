import { test } from "node:test";
import assert from "node:assert/strict";
import { categorise, parseVerdict, type CategoryInput, type Classifier } from "./categorise.ts";

test("verdicts parse from JSON, even wrapped in text", () => {
  assert.deepEqual(parseVerdict('{"category":"pool-health","reason":"reports SaucerSwap pool depth"}'), {
    category: "pool-health",
    reason: "reports SaucerSwap pool depth",
  });
  assert.equal(parseVerdict('Sure: {"category":"Risk","reason":"x"}').category, "risk");
  assert.throws(() => parseVerdict('{"category":"weather","reason":"x"}'));
});

test("cached verdicts are reused until the seller's text changes", async () => {
  let calls = 0;
  const classify: Classifier & { model: string } = Object.assign(
    async () => (calls++, { category: "price-signal" as const, reason: "quotes HBAR" }),
    { model: "m" },
  );
  const input: CategoryInput = { ens: "a.ix.eth", name: "a", endpoint: "https://a/x", method: "GET", description: "HBAR price" };
  const first = await categorise([input], {}, classify);
  assert.deepEqual(first.changed, ["a.ix.eth"]);
  const again = await categorise([input], first.cache, classify);
  assert.deepEqual(again.changed, []);
  const edited = await categorise([{ ...input, description: "pool depth" }], first.cache, classify);
  assert.deepEqual(edited.changed, ["a.ix.eth"]);
  assert.equal(calls, 2);
});
