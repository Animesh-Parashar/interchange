import { test } from "node:test";
import assert from "node:assert/strict";
import type { Seller } from "@ix/shared";
import type { BuyRequest, BuyResult } from "@ix/payout";
import type { DecisionInput } from "@ix/ledger";
import { approvePending, runCycle, type CycleDeps } from "./cycle.ts";
import type { ChainReader, SwapExecutor, SwapParams } from "./chain.ts";
import { parseModelDecision, type Decider } from "./decide.ts";
import { intentHash, type SwapIntent } from "./naysayer.ts";
import { policyFromEnv } from "./policy.ts";
import { memoryStore } from "./store.ts";

const USDC = "0.0.429274";
const H = 100_000_000n;
const ORACLE = 0.04561758;
const today = () => new Date().toISOString().slice(0, 10);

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
function chain(ratio: number): ChainReader {
  return {
    chainlink: async () => ({ price: ORACLE, answer: 4_561_758n, updatedAt: 0, ageSec: 600 }),
    quote: async (p: SwapParams) => ({ amountOut: BigInt(Math.floor((Number(p.amountIn) / 1e8) * ORACLE * ratio * 1e6)), gas: 500_000 }),
  };
}

const decider = (answer: string): Decider => async () => ({ model: "test-model", raw: answer, parsed: parseModelDecision(answer) });

type Check = { name: string; code: number; ok: boolean; detail: string };
const NO_QUOTE: Check = { name: "POOL_DRIFT", code: 10, ok: false, detail: "no pool quote available for fee tier 1500; refusing to rule a swap we cannot price" };
const SLIPPAGE: Check = { name: "SLIPPAGE_TOO_LOOSE", code: 9, ok: false, detail: "minAmountOut 1 vs oracle floor 136000 (100 bps)" };

interface Verdict {
  granted?: boolean;
  failing?: Check[];
  critic?: { decision: string; code?: number };
  wrongIntent?: boolean;
  unreachable?: boolean;
}

function deps(o: { answer: string; verdict?: Verdict; ratio?: number; env?: Record<string, string> }) {
  const bought: { ens: string; req: BuyRequest }[] = [];
  const purchases: { orderId: string; ens: string }[] = [];
  const decisions: DecisionInput[] = [];
  const swaps: (SwapParams & { gas: number })[] = [];
  const events: string[] = [];
  let seq = 100;
  let ruling = 40;
  const v = o.verdict ?? { granted: true };
  const buy = async (s: Seller, req: BuyRequest): Promise<BuyResult> => {
    bought.push({ ens: s.ens, req });
    events.push(`buy ${s.ens.split(".")[0]}`);
    const paid = { ok: true, status: 200, amount: s.price, asset: s.asset, payTo: s.payTo, latencyMs: 3, attempts: 2, txId: "0.0.7162784@1796500000.1" };
    if (s.ens.startsWith("oracle7")) return { ...paid, body: { pair: "HBAR-USD", price: 0.0457 } };
    if (v.unreachable) return { ...paid, ok: false, status: 0, body: null, error: "timeout", txId: undefined, amount: "0" };
    const intent = (req.body as { intent: SwapIntent }).intent;
    const granted = Boolean(v.granted);
    const ih = v.wrongIntent ? intentHash({ ...intent, minAmountOut: "1" }) : intentHash(intent);
    const checks = [{ name: "SLIPPAGE_TOO_LOOSE", code: 9, ok: true, detail: "ok" }, ...(v.failing ?? [])];
    const seqNo = ++ruling;
    return {
      ...paid,
      body: {
        id: `ruling-${seqNo}`,
        granted,
        reasonName: granted ? "OK" : (v.failing?.[0]?.name ?? "UNKNOWN"),
        explanation: granted ? "GRANTED: every check passed" : `DENIED (${v.failing?.[0]?.name})`,
        checks,
        critic: v.critic ?? { status: "ok", decision: granted ? "ALLOW" : "AGREE" },
        intentHash: ih,
        verdict: { intentHash: ih, granted, hcsSeq: String(seqNo) },
        hcs: { topic: "0.0.11727107", seq: seqNo, url: `https://hashscan.io/testnet/topic/0.0.11727107/message/${seqNo}` },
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
    policy: policyFromEnv(o.env ?? {}),
    account: "0.0.11735107",
    evmAddress: "0x8e47bc42a12db42e77aa0d06e87f235aa3c12665",
    balances: async () => ({ hbar: 900n * H, tokens: { [USDC]: 200_000n, "0.0.5449": 121_000_000n }, at: "" }),
    networkRate: async () => 0.04503,
    chain: chain(o.ratio ?? 0.955),
    decide: decider(o.answer),
    sellers: () => SELLERS,
    tape: () => [],
    packPrefer: ["naysayer.interchange.eth"],
    buy,
    onPurchase: (orderId, s) => purchases.push({ orderId, ens: s.ens }),
    record: async (dec) => {
      decisions.push(dec);
      events.push(`hcs ${dec.chosen}`);
      return { ok: true, sequenceNumber: seq++ };
    },
    executor,
    store,
  };
  return { d, bought, purchases, decisions, swaps, events, store };
}

const SWAP2 = '{"action":"SWAP","hbarIn":2,"reason":"USDC covers 17 packs, policy wants 50"}';

test("the model's facts count only 0.0.429274 as USDC and carry the target for the next packs", async () => {
  let seen: any;
  const t = deps({ answer: SWAP2 });
  t.d.decide = async (facts) => ((seen = facts), { model: "m", raw: "", parsed: { ok: true, decision: { action: "HOLD", hbarIn: 0, reason: "x" } } });
  await runCycle(t.d);
  assert.equal(seen.balances.usdc, 0.2);
  assert.equal(seen.demand.usdcPerOrder, 0.01);
  assert.equal(seen.demand.targetPacks, 50);
  assert.equal(seen.demand.targetUsdc, 0.5);
  assert.equal(seen.demand.shortfallUsdc, 0.3);
});

test("dry run: no purchase, no HCS write, no proposal", async () => {
  const t = deps({ answer: SWAP2 });
  const r = await runCycle(t.d);
  assert.equal(r.mode, "dry-run");
  assert.equal(r.outcome, "WOULD_PROPOSE");
  assert.equal(t.bought.length, 0);
  assert.equal(t.decisions.length, 0);
  assert.deepEqual(t.store.load().pending, {});
  assert.equal(r.intent?.amountIn, "200000000");
});

test("a real cycle never swaps: a granted proposal waits for approval", async () => {
  const t = deps({ answer: SWAP2 });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "PENDING");
  assert.equal(t.swaps.length, 0);
  assert.deepEqual(t.events, ["buy oracle7", "buy naysayer", "hcs PENDING 2 HBAR"]);
  assert.match(t.decisions[0]!.reason, /Naysayer GRANTED #41 on 0\.0\.11727107/);
  assert.match(t.decisions[0]!.reason, new RegExp(`pnpm treasury:approve ${r.id}`));
  const p = t.store.load().pending[r.id]!;
  assert.equal(p.status, "PENDING");
  assert.equal(p.decisionSeq, 100);
  assert.equal(p.ruling?.hcsSeq, "41");
  assert.equal(p.expectedOut, r.minOut!.poolOut.toString());
  // Every paid purchase is reported under the treasury order id, for COST lines.
  assert.deepEqual(t.purchases.map((x) => [x.orderId, x.ens.split(".")[0]]), [[r.id, "oracle7"], [r.id, "naysayer"]]);
});

test("the intent's minimum is the fresh pool quote less slippage, and the mandate travels with it", async () => {
  const t = deps({ answer: SWAP2 });
  const r = await runCycle(t.d, { execute: true });
  const req = t.bought[1]!.req.body as { intent: SwapIntent; context: { mandate: { maxSlippageBps: number } } };
  const pool = r.minOut!.poolOut;
  assert.equal(req.intent.minAmountOut, ((pool * 9_950n) / 10_000n).toString());
  assert.equal(req.intent.poolFee, 1500);
  assert.equal(req.context.mandate.maxSlippageBps, 650);
});

test("approval: Naysayer again on a fresh intent, approval on HCS before the swap, result after", async () => {
  const t = deps({ answer: SWAP2 });
  const r = await runCycle(t.d, { execute: true });
  const a = await approvePending(t.d, r.id);
  assert.equal(a.outcome, "SWAPPED");
  assert.deepEqual(t.events.slice(3), ["buy naysayer", "hcs APPROVED SWAP 2 HBAR", "swap", "hcs SWAPPED"]);
  assert.match(t.decisions[1]!.reason, new RegExp(`approved by operator \\(pending ${r.id}, decision #100\\) \\| Naysayer GRANTED #42`));
  const intent = (t.bought[2]!.req.body as { intent: SwapIntent }).intent;
  assert.equal(t.swaps[0]!.amountIn, 2n * H);
  assert.equal(t.swaps[0]!.minOut.toString(), intent.minAmountOut);
  assert.equal(t.swaps[0]!.deadline, intent.deadline);
  assert.match(t.decisions[2]!.reason, /0\.0\.11735107@1796500100\.5/);
  assert.equal(a.swap?.hashscan, "https://hashscan.io/testnet/transaction/1796500102.000000001");
  assert.equal(t.store.load().days[today()], "200000000");
  assert.equal(t.store.load().pending[r.id]?.status, "SWAPPED");
  await assert.rejects(approvePending(t.d, r.id), /SWAPPED, not PENDING/);
});

test("a no-quote denial is advisory: recorded on the proposal, not blocking", async () => {
  const t = deps({ answer: SWAP2, verdict: { failing: [NO_QUOTE] } });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "PENDING");
  assert.equal(r.ruling?.advisory, true);
  assert.match(t.decisions[0]!.reason, /Naysayer DENIED \(advisory, not blocking\) #41 on 0\.0\.11727107 id ruling-41: POOL_DRIFT: no pool quote available/);
  assert.equal(t.store.load().pending[r.id]?.ruling?.advisory, true);
  const a = await approvePending(t.d, r.id);
  assert.equal(a.outcome, "SWAPPED");
});

test("every other denial blocks", async () => {
  for (const verdict of [
    { failing: [SLIPPAGE] },
    { failing: [NO_QUOTE, SLIPPAGE] },
    { failing: [NO_QUOTE], critic: { decision: "DENY", code: 3 } },
    { failing: [{ ...NO_QUOTE, detail: "SaucerSwap quote 1 vs oracle-implied 2 (-5000 bps; max adverse 300)" }] },
    { granted: true, wrongIntent: true },
    { unreachable: true },
  ] satisfies Verdict[]) {
    const t = deps({ answer: SWAP2, verdict });
    const r = await runCycle(t.d, { execute: true });
    assert.equal(r.outcome, "DENIED", JSON.stringify(verdict));
    assert.equal(t.decisions[0]!.chosen, "DENIED");
    assert.deepEqual(t.store.load().pending, {});
  }
});

test("with no advisory codes configured, the no-quote denial blocks too", async () => {
  const t = deps({ answer: SWAP2, verdict: { failing: [NO_QUOTE] }, env: { TREASURY_NAYSAYER_ADVISORY_CODES: "" } });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "DENIED");
});

test("a denial at approval time stops the swap", async () => {
  const t = deps({ answer: SWAP2 });
  const r = await runCycle(t.d, { execute: true });
  const s = t.store.load();
  t.d.buy = async (sel, req) => {
    const out = await deps({ answer: SWAP2, verdict: { failing: [SLIPPAGE] } }).d.buy!(sel, req);
    return out;
  };
  t.d.store.save(s);
  const a = await approvePending(t.d, r.id);
  assert.equal(a.outcome, "DENIED");
  assert.equal(t.swaps.length, 0);
  assert.equal(t.store.load().pending[r.id]?.status, "DENIED");
});

test("a rejected model answer holds without asking Naysayer", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":2,"reason":"x","tokenOut":"0.0.5449"}' });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "HOLD");
  assert.match(r.summary, /model answer rejected/);
  assert.deepEqual(t.bought.map((b) => b.ens.split(".")[0]), ["oracle7"]);
  assert.equal(t.decisions[0]!.chosen, "HOLD");
});

test("a pool further under the oracle than the limit holds before Naysayer is paid", async () => {
  const t = deps({ answer: SWAP2, ratio: 0.93 });
  const r = await runCycle(t.d, { execute: true });
  assert.equal(r.outcome, "HOLD");
  assert.match(r.summary, /under the oracle \(max 600\)/);
  assert.deepEqual(t.bought.map((b) => b.ens.split(".")[0]), ["oracle7"]);
});

test("an approved swap still respects the daily cap", async () => {
  const t = deps({ answer: '{"action":"SWAP","hbarIn":5,"reason":"USDC short"}' });
  const r = await runCycle(t.d, { execute: true });
  const s = t.store.load();
  s.days[today()] = (15n * H).toString();
  t.store.save(s);
  const a = await approvePending(t.d, r.id);
  assert.equal(a.outcome, "HOLD");
  assert.equal(t.swaps.length, 0);
  assert.equal(t.store.load().pending[r.id]?.status, "HELD");
  assert.match(t.decisions[1]!.reason, /approved by operator .* but code: daily cap/);
});
