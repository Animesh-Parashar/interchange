import { test } from "node:test";
import assert from "node:assert/strict";
import type { Seller } from "@ix/shared";
import type { BuyRequest, BuyResult } from "@ix/payout";
import type { DecisionInput } from "@ix/ledger";
import { approvePending, runCycle, type CycleDeps } from "./cycle.ts";
import type { ChainReader, SwapExecutor, SwapParams } from "./chain.ts";
import type { Decider } from "./decide.ts";
import { intentHash, type SwapIntent } from "./naysayer.ts";
import { policyFromEnv } from "./policy.ts";
import { memoryStore } from "./store.ts";

const USDC = "0.0.429274";
const H = 100_000_000n;
const ORACLE = 0.04561758;

const seller = (label: string, category: Seller["category"], asset: string, price: string, method: "GET" | "POST" = "GET"): Seller => ({
  ens: `${label}.interchange.eth`,
  name: label,
  endpoint: `https://${label}.example/x`,
  method,
  price,
  asset,
  payTo: "0.0.1",
  category,
  reliability: { probes: 0, success: 0, lastOk: null, consecutiveFails: 0 },
  status: "live",
  own: false,
});
const SELLERS = [seller("oracle7", "price-signal", "HBAR", "1000000"), seller("naysayer", "risk", USDC, "10000", "POST")];

/** Pool paying `ratio` of the oracle price, linear in size. */
function chain(ratio = 0.999, calls: SwapParams[] = []): ChainReader {
  return {
    chainlink: async () => ({ price: ORACLE, answer: 4_561_758n, updatedAt: 0, ageSec: 600 }),
    quote: async (p) => {
      calls.push(p);
      return { amountOut: BigInt(Math.floor((Number(p.amountIn) / 1e8) * ORACLE * ratio * 1e6)), gas: 500_000 };
    },
  };
}

const decider = (answer: string): Decider => async () => ({ model: "test-model", raw: answer, parsed: (await import("./decide.ts")).parseModelDecision(answer) });

type Verdict = "GRANTED" | "DENIED" | "WRONG_INTENT";

function deps(o: { answer: string; verdict?: Verdict; ratio?: number; hbar?: bigint } = { answer: "" }) {
  const bought: { ens: string; req: BuyRequest }[] = [];
  const decisions: DecisionInput[] = [];
  const swaps: (SwapParams & { gas: number })[] = [];
  const events: string[] = [];
  let seq = 100;
  const buy = async (s: Seller, req: BuyRequest): Promise<BuyResult> => {
    bought.push({ ens: s.ens, req });
    events.push(`buy ${s.ens.split(".")[0]}`);
    const paid = { ok: true, status: 200, amount: s.price, asset: s.asset, payTo: s.payTo, latencyMs: 3, attempts: 2, txId: "0.0.7162784@1796500000.1" };
    if (s.ens.startsWith("oracle7")) return { ...paid, body: { pair: "HBAR-USD", price: 0.0457 } };
    const intent = (req.body as { intent: SwapIntent }).intent;
    const granted = o.verdict === "GRANTED" || o.verdict === "WRONG_INTENT";
    const ih = o.verdict === "WRONG_INTENT" ? intentHash({ ...intent, minAmountOut: "1" }) : intentHash(intent);
    return {
      ...paid,
      body: {
        id: "ruling-1",
        granted,
        reasonName: granted ? "OK" : "POOL_DRIFT",
        explanation: granted ? "GRANTED: every check passed" : "DENIED (POOL_DRIFT)",
        checks: [{ name: "POOL_DRIFT", ok: granted, detail: granted ? "ok" : "no pool quote available for fee tier 1500" }],
        intentHash: ih,
        verdict: { intentHash: ih, granted, hcsSeq: "77" },
        hcs: { topic: "0.0.11727107", seq: 77, url: "https://hashscan.io/testnet/topic/0.0.11727107/message/77" },
      },
    };
  };
  const executor: SwapExecutor = {
    swap: async (p) => {
      swaps.push(p);
      events.push("swap");
      return { ok: true, txId: "0.0.11735107@1796500100.5", status: "SUCCESS", amountOut: p.minOut + 500n, consensusTimestamp: "1796500102.000000001" };
    },
  };
  const store = memoryStore();
  const d: CycleDeps = {
    policy: policyFromEnv({}),
    account: "0.0.11735107",
    evmAddress: "0x8e47bc42a12db42e77aa0d06e87f235aa3c12665",
    balances: async () => ({ hbar: o.hbar ?? 900n * H, tokens: { [USDC]: 200_000n, "0.0.5449": 121_000_000n }, at: "" }),
    networkRate: async () => 0.04503,
    chain: chain(o.ratio),
    decide: decider(o.answer),
    sellers: () => SELLERS,
    tape: () => [],
    packPrefer: ["naysayer.interchange.eth"],
    buy,
    onPurchase: () => {},
    record: async (dec) => {
      decisions.push(dec);
      events.push(`hcs ${dec.chosen}`);
      return { ok: true, sequenceNumber: seq++ };
    },
    executor,
    store,
  };
  return { d, bought, decisions, swaps, events, store };
}

test("the model's facts count only 0.0.429274 as USDC", async () => {
  let seen: unknown;
  const t = deps({ answer: '{"action":"HOLD","hbarIn":0,"reason":"enough"}' });
  t.d.decide = async (facts) => ((seen = facts), { model: "m", raw: "", parsed: { ok: true, decision: { action: "HOLD", hbarIn: 0, reason: "x" } } });
  await runCycle(t.d);
  assert.equal((seen as { balances: { usdc: number } }).balances.usdc, 0.2);
});

test("dry run: no purchase, no HCS write, no swap", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"USDC short"}', verdict: "GRANTED" });
  const r = await runCycle(t.d);
  assert.equal(r.mode, "dry-run");
  assert.equal(r.outcome, "WOULD_SWAP");
  assert.deepEqual(t.bought, []);
  assert.deepEqual(t.decisions, []);
  assert.equal(t.swaps.length, 0);
  assert.equal(r.intent?.amountIn, "200000000");
});

test("GRANTED: bought signal, decision on HCS before the swap, result after", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"USDC covers 17 orders, policy wants 50"}', verdict: "GRANTED" });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "SWAPPED");
  assert.deepEqual(t.events, ["buy oracle7", "buy naysayer", "hcs SWAP 2 HBAR", "swap", "hcs SWAPPED"]);
  assert.equal(r.facts?.hbarUsd.bought?.price, 0.0457);
  // Naysayer ruled on exactly the swap that was sent.
  const intent = (t.bought[1]!.req.body as { intent: SwapIntent }).intent;
  assert.equal(intent.amountIn, "200000000");
  assert.equal(intent.poolFee, 1500);
  assert.equal(t.swaps[0]!.amountIn, 2n * H);
  assert.equal(t.swaps[0]!.minOut.toString(), intent.minAmountOut);
  assert.equal(t.swaps[0]!.deadline, intent.deadline);
  // Minimum is at or above Naysayer's oracle floor (implied less 100 bps).
  const implied = (2n * H * 4_561_758n * 1_000_000n) / 10n ** 16n;
  assert.ok(BigInt(intent.minAmountOut) >= (implied * 9_900n) / 10_000n);
  assert.match(t.decisions[0]!.reason, /Naysayer GRANTED #77 on 0\.0\.11727107/);
  assert.match(t.decisions[1]!.reason, /0\.0\.11735107@1796500100\.5/);
  assert.deepEqual(r.decisions.map((x) => x.seq), [100, 101]);
  assert.equal(r.swap?.hashscan, "https://hashscan.io/testnet/transaction/1796500102.000000001");
  assert.equal(t.store.load().days[new Date().toISOString().slice(0, 10)], "200000000");
});

test("DENIED: the ruling is recorded and nothing is swapped", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"short"}', verdict: "DENIED" });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "DENIED");
  assert.equal(t.swaps.length, 0);
  assert.deepEqual(t.events, ["buy oracle7", "buy naysayer", "hcs DENIED"]);
  assert.match(t.decisions[0]!.reason, /Naysayer DENIED #77.*POOL_DRIFT: no pool quote/);
});

test("a GRANTED ruling for a different intent does not allow the swap", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"short"}', verdict: "WRONG_INTENT" });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "DENIED");
  assert.equal(t.swaps.length, 0);
  assert.match(r.ruling!.reason, /not ours/);
});

test("Naysayer unreachable counts as not granted", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"short"}', verdict: "GRANTED" });
  const inner = t.d.buy!;
  t.d.buy = async (s, req) => (s.ens.startsWith("naysayer") ? { ok: false, status: 0, body: null, amount: "0", asset: USDC, payTo: "", latencyMs: 1, attempts: 1, error: "timeout" } : inner(s, req));
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "DENIED");
  assert.equal(t.swaps.length, 0);
});

test("a rejected model answer holds without asking Naysayer", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"x","tokenOut":"0.0.5449"}', verdict: "GRANTED" });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "HOLD");
  assert.match(r.summary, /model answer rejected/);
  assert.deepEqual(t.bought.map((b) => b.ens.split(".")[0]), ["oracle7"]);
  assert.equal(t.decisions[0]!.chosen, "HOLD");
});

test("a pool far under the oracle holds before Naysayer is paid", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"short"}', verdict: "GRANTED", ratio: 0.955 });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "HOLD");
  assert.match(r.summary, /under the oracle/);
  assert.deepEqual(t.bought.map((b) => b.ens.split(".")[0]), ["oracle7"]);
  assert.equal(t.swaps.length, 0);
});

test("above the approval threshold: PENDING on HCS, swap only after approval, Naysayer still asked", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":4,"reason":"USDC short"}', verdict: "GRANTED" });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "PENDING");
  assert.equal(t.swaps.length, 0);
  assert.equal(t.decisions[0]!.chosen, "PENDING 4 HBAR");
  assert.equal(t.store.load().pending[r.id]?.status, "PENDING");
  assert.equal(t.store.load().pending[r.id]?.decisionSeq, 100);

  const a = await approvePending(t.d, r.id);
  assert.equal(a.outcome, "SWAPPED");
  assert.equal(t.swaps[0]!.amountIn, 4n * H);
  assert.match(t.decisions[1]!.reason, /approved by operator \(pending decision treasury_\w+ #100\)/);
  assert.equal(t.store.load().pending[r.id]?.status, "SWAPPED");
  await assert.rejects(approvePending(t.d, r.id), /SWAPPED, not PENDING/);
});

test("an approved swap still respects the daily cap", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":5,"reason":"USDC short"}', verdict: "GRANTED" });
  const r = await runCycle(t.d, { execute: true });
  const s = t.store.load();
  s.days[new Date().toISOString().slice(0, 10)] = (15n * H).toString();
  t.store.save(s);
  const a = await approvePending(t.d, r.id);
  assert.equal(a.outcome, "HOLD");
  assert.equal(t.swaps.length, 0);
  assert.equal(t.store.load().pending[r.id]?.status, "HELD");
});
