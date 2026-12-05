import { test } from "node:test";
import assert from "node:assert/strict";
import { minUsdcOut, swapIntent, swapPrice } from "./inputs.ts";

// The floor a Chainlink-based checker computes: amountIn * answer * 1e6 / 1e16, less its tolerance.
const checkerFloor = (amountIn: bigint, answer: bigint, bps: bigint) => ((amountIn * answer * 1_000_000n) / 10n ** 16n * (10_000n - bps)) / 10_000n;

test("minimum output scales with the amount in and rounds down like an on-chain consumer", () => {
  assert.equal(minUsdcOut(0.05, 0, 500_000_000n), "250000"); // 5 HBAR at $0.05
  assert.equal(minUsdcOut(0.04561758, 0), "45617");
  assert.equal(minUsdcOut(0.04561758, 0, 300_000_000n), "136852");
  assert.equal(minUsdcOut(0, 50), "1");
});

test("a minimum from the Chainlink answer is never under a 100 bps Chainlink floor", () => {
  for (const answer of [4_561_758n, 4_529_933n, 5_000_001n, 3_333_333n]) {
    for (const amountIn of [100_000_000n, 300_000_000n, 500_000_000n, 123_456_789n]) {
      const ours = BigInt(minUsdcOut(Number(answer) / 1e8, 50, amountIn));
      assert.ok(ours >= checkerFloor(amountIn, answer, 100n), `answer ${answer} amountIn ${amountIn}`);
    }
  }
});

test("the network exchange rate is ~1.3% under Chainlink, which a 100 bps floor rejects", () => {
  const chainlink = 4_561_758n;
  const network = minUsdcOut(0.0450333, 100);
  assert.ok(BigInt(network) < checkerFloor(100_000_000n, chainlink, 100n));
});

test("swap intent prefers the reference price over the network rate", () => {
  assert.deepEqual(swapPrice({ hbarUsd: 0.045 }), { price: 0.045, source: "hedera-exchange-rate" });
  assert.deepEqual(swapPrice({ hbarUsd: 0.045, swapRef: { price: 0.0456, source: "chainlink" } }), { price: 0.0456, source: "chainlink" });
  const intent = swapIntent({ pair: "HBAR-USDC", hbarUsd: 0.045, swapRef: { price: 0.04561758, source: "chainlink" }, slippageBps: 50 });
  assert.equal(intent.minAmountOut, "45388");
  assert.equal(intent.amountIn, "100000000");
  assert.equal(intent.poolFee, 1500);
  assert.equal(intent.tokenOut, "0x0000000000000000000000000000000000068cda");
  assert.equal(intent.target, "0x0000000000000000000000000000000000159398");
});

test("swap intent takes the amount, a higher pool minimum and a memo, but never goes under the floor", () => {
  const ctx = { pair: "HBAR-USDC" as const, swapRef: { price: 0.04561758, source: "chainlink" }, slippageBps: 50, amountIn: 300_000_000n };
  const floor = swapIntent(ctx).minAmountOut;
  assert.equal(floor, minUsdcOut(0.04561758, 50, 300_000_000n));
  assert.equal(swapIntent({ ...ctx, minAmountOut: 1n }).minAmountOut, floor);
  assert.equal(swapIntent({ ...ctx, minAmountOut: "999999" }).minAmountOut, "999999");
  const memo = swapIntent({ ...ctx, memo: "x".repeat(400) }).memo;
  assert.equal(memo?.length, 280);
});
