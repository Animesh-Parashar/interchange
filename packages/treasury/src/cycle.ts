// One treasury cycle: observe, let the model decide, bound its answer in code, ask Naysayer, swap.
// Every decision goes to the HCS decision topic; a swap's decision is written before the swap is sent
// and its result after.
import { randomBytes } from "node:crypto";
import type { Hex } from "viem";
import type { Candidate, Seller, TapeEntry } from "@ix/shared";
import type { BuyRequest, BuyResult } from "@ix/payout";
import type { DecisionInput } from "@ix/ledger";
import { swapIntent, type Balances } from "@ix/router";
import { TESTNET, type ChainReader, type OraclePrice, type SwapExecutor } from "./chain.ts";
import type { Decider, DecideResult, Facts, ModelDecision } from "./decide.ts";
import { minOutFor, sizeSwap, tinybarToHbar, type MinOut, type Sized } from "./guard.ts";
import { askNaysayer, type Ruling, type SwapIntent } from "./naysayer.ts";
import { buySignal, demand, runway, type BoughtSignal, type Demand } from "./observe.ts";
import type { Policy } from "./policy.ts";
import { dayOf, swappedOn, type PendingSwap, type TreasuryStore } from "./store.ts";

export interface Recorded {
  ok: boolean;
  sequenceNumber?: number;
  error?: string;
}

export interface CycleDeps {
  policy: Policy;
  /** Router account and the EVM address the swap pays USDC to. */
  account: string;
  evmAddress: Hex;
  usdc?: string;
  balances(): Promise<Balances>;
  networkRate(): Promise<number | null>;
  chain: ChainReader;
  decide: Decider;
  /** Catalogue listings with the router's categories applied. */
  sellers(): Seller[];
  /** ENS lookup of a seller at the moment of buying; falls back to the catalogue listing. */
  resolve?: (ens: string) => Promise<Seller | null>;
  tape(): TapeEntry[];
  naysayerEns?: string;
  /** Pack sellers taken whenever buyable (PACK_PREFER), for the demand estimate. */
  packPrefer?: string[];
  /** x402 purchase with the router's caps. Needed for --execute. */
  buy?: (s: Seller, req: BuyRequest) => Promise<BuyResult>;
  /** Every purchase, for COST lines on the ledger. */
  onPurchase?: (orderId: string, s: Seller, r: BuyResult) => void;
  /** Writes a decision to the HCS decision topic and resolves once it is there. */
  record?: (d: DecisionInput) => Promise<Recorded>;
  executor?: SwapExecutor;
  store: TreasuryStore;
  log?: (m: string) => void;
  now?: () => Date;
}

export interface CycleReport {
  id: string;
  mode: "dry-run" | "execute";
  outcome: "HOLD" | "PENDING" | "DENIED" | "SWAPPED" | "FAILED" | "WOULD_SWAP";
  summary: string;
  facts?: Facts;
  model?: { name: string; raw: string; decision?: ModelDecision; rejected?: string };
  sized?: Sized;
  minOut?: MinOut;
  intent?: SwapIntent;
  ruling?: Ruling;
  swap?: { txId: string; status: string; amountOut?: string; consensusTimestamp?: string; hashscan?: string };
  signal?: BoughtSignal | null;
  decisions: { chosen: string; seq?: number; error?: string }[];
}

const newId = (now: Date) => `treasury_${now.toISOString().replace(/[-:T]/g, "").slice(0, 12)}_${randomBytes(2).toString("hex")}`;
const usdcNum = (u: bigint) => Number(u) / 1e6;
const fmtUsdc = (u: bigint) => usdcNum(u).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
const hb = (t: bigint) => String(tinybarToHbar(t));

interface Observed {
  balances: Balances;
  oracle: OraclePrice | null;
  networkRate: number | null;
  demand: Demand;
  signal: BoughtSignal | null;
  facts: Facts;
}

async function observe(d: CycleDeps, id: string, execute: boolean): Promise<Observed> {
  const log = d.log ?? (() => {});
  const now = d.now?.() ?? new Date();
  const usdc = d.usdc ?? TESTNET.usdc;
  const p = d.policy;
  const [balances, networkRate, oracle] = await Promise.all([
    d.balances(),
    d.networkRate().catch(() => null),
    d.chain.chainlink().catch((e) => (log(`chainlink read failed: ${(e as Error).message}`), null)),
  ]);
  const dem = demand({ tape: d.tape().filter((t) => !t.orderId.startsWith("treasury_")), sellers: d.sellers(), usdc, expectedOrders: p.expectedOrders, prefer: d.packPrefer, now });

  let signal: BoughtSignal | null = null;
  if (execute && d.buy) {
    const buy = d.buy;
    signal = await buySignal({
      sellers: await resolveAll(d, d.sellers()),
      prefer: p.signalPrefer,
      maxTinybar: p.signalMaxTinybar,
      buy,
      onPurchase: (s, r) => d.onPurchase?.(id, s, r),
      log,
    });
  }

  const quoteAt = async (hbar: number) => {
    const amountIn = BigInt(Math.round(hbar * 1e8));
    if (amountIn <= 0n) return null;
    try {
      const q = await d.chain.quote({ amountIn, minOut: 0n, recipient: d.evmAddress, deadline: Math.floor(now.getTime() / 1000) + 300 });
      return usdcNum(q.amountOut) / hbar;
    } catch (e) {
      log(`pool quote for ${hbar} HBAR failed: ${(e as Error).message}`);
      return null;
    }
  };
  const [at1, atMax] = await Promise.all([quoteAt(1), quoteAt(p.maxSwapHbar)]);
  const usdcBal = balances.tokens[usdc] ?? 0n;
  const swapped = swappedOn(d.store.load(), dayOf(now));
  const target = dem.usdcPerOrder * BigInt(Math.max(p.usdcOrders, dem.expectedOrders));
  const facts: Facts = {
    balances: { hbar: tinybarToHbar(balances.hbar), usdc: usdcNum(usdcBal) },
    demand: {
      usdcPerOrder: usdcNum(dem.usdcPerOrder),
      hbarPerOrder: tinybarToHbar(dem.hbarPerOrder),
      basis: dem.basis,
      ordersSeenLast24h: dem.ordersSeen,
      expectedOrders: dem.expectedOrders,
      pendingUsdc: usdcNum(dem.pendingUsdc),
      targetUsdc: usdcNum(target),
      shortfallUsdc: usdcNum(target > usdcBal ? target - usdcBal : 0n),
      usdcSellers: dem.usdcParts.map((u) => `${u.ens} ${fmtUsdc(BigInt(u.price))} USDC (${u.category})`),
    },
    runwayOrders: {
      usdc: runway(usdcBal, dem.usdcPerOrder),
      hbar: runway(balances.hbar - BigInt(Math.round(p.hbarReserve * 1e8)), dem.hbarPerOrder),
    },
    hbarUsd: {
      chainlink: oracle ? { price: oracle.price, ageMin: Math.round(oracle.ageSec / 60) } : null,
      networkRate,
      bought: signal ? { price: signal.price, seller: signal.ens } : null,
    },
    pool: {
      venue: `SaucerSwap V2 WHBAR/USDC 0.15% (${TESTNET.pool})`,
      usdcPerHbar1: at1,
      usdcPerHbarAtMax: atMax,
      gapToOracleBps: at1 !== null && oracle ? Math.round(((at1 - oracle.price) / oracle.price) * 10_000) : null,
    },
    swappedTodayHbar: tinybarToHbar(swapped),
  };
  return { balances, oracle, networkRate, demand: dem, signal, facts };
}

async function resolveAll(d: CycleDeps, sellers: Seller[]): Promise<Seller[]> {
  if (!d.resolve) return sellers;
  return Promise.all(
    sellers.map(async (s) => {
      const r = await d.resolve!(s.ens).catch(() => null);
      return r ? { ...r, category: s.category, status: s.status } : s;
    }),
  );
}

/** Short facts line for the decision topic (a message is at most 1 KiB). */
function factsLine(f: Facts): string {
  const px = f.hbarUsd;
  return [
    `bal ${f.balances.hbar.toFixed(2)} HBAR / ${f.balances.usdc} USDC`,
    `USDC ${f.demand.usdcPerOrder}/order x ${f.demand.expectedOrders} = ${f.demand.pendingUsdc} (${f.demand.basis})`,
    `runway ${f.runwayOrders.usdc ?? "-"} USDC / ${f.runwayOrders.hbar ?? "-"} HBAR orders`,
    `HBAR/USD chainlink ${px.chainlink?.price ?? "-"} net ${px.networkRate?.toFixed(6) ?? "-"} bought ${px.bought ? `${px.bought.price} (${px.bought.seller.split(".")[0]})` : "-"}`,
    `pool ${f.pool.usdcPerHbar1?.toFixed(6) ?? "-"} (${f.pool.gapToOracleBps ?? "-"} bps)`,
  ].join("; ");
}

function candidates(signal: BoughtSignal | null | undefined, ruling?: Ruling, naysayer?: Seller): Candidate[] {
  const c: Candidate[] = [];
  if (signal) c.push({ ens: signal.ens, price: signal.amount, asset: signal.asset, score: signal.price, latencyMs: signal.latencyMs });
  if (ruling && naysayer) c.push({ ens: naysayer.ens, price: ruling.payment.amount, asset: ruling.payment.asset, score: ruling.granted ? 1 : 0 });
  return c;
}

async function record(d: CycleDeps, r: CycleReport, input: Omit<DecisionInput, "type" | "orderId">): Promise<void> {
  const entry: CycleReport["decisions"][number] = { chosen: input.chosen ?? "null" };
  r.decisions.push(entry);
  if (r.mode !== "execute" || !d.record) return;
  const w = await d.record({ type: "SWAP", orderId: r.id, ...input }).catch((e) => ({ ok: false, error: (e as Error).message }) as Recorded);
  if (w.ok) entry.seq = w.sequenceNumber;
  else entry.error = w.error;
}

const rulingLine = (ru: Ruling) =>
  `Naysayer ${ru.granted ? "GRANTED" : "DENIED"}${ru.hcsSeq ? ` #${ru.hcsSeq}` : ""}${ru.hcsTopic ? ` on ${ru.hcsTopic}` : ""}${ru.id ? ` id ${ru.id}` : ""}${ru.granted ? "" : `: ${ru.failing[0] ?? ru.reason}`}`;

/** One cycle. Dry run (the default) pays for nothing, writes nothing and never swaps. */
export async function runCycle(d: CycleDeps, opts: { execute?: boolean } = {}): Promise<CycleReport> {
  const now = d.now?.() ?? new Date();
  const id = newId(now);
  const execute = Boolean(opts.execute);
  const r: CycleReport = { id, mode: execute ? "execute" : "dry-run", outcome: "HOLD", summary: "", decisions: [] };

  const o = await observe(d, id, execute);
  r.facts = o.facts;
  r.signal = o.signal;

  let decided: DecideResult;
  try {
    decided = await d.decide(o.facts, d.policy);
  } catch (e) {
    decided = { model: "unavailable", raw: "", parsed: { ok: false, error: `model call failed: ${(e as Error).message}` } };
  }
  r.model = { name: decided.model, raw: decided.raw };
  if (!decided.parsed.ok) {
    r.model.rejected = decided.parsed.error;
    r.summary = `HOLD: model answer rejected (${decided.parsed.error})`;
    await record(d, r, { candidates: candidates(o.signal), chosen: "HOLD", reason: `${r.summary}. ${factsLine(o.facts)}` });
    return r;
  }
  const md = decided.parsed.decision;
  r.model.decision = md;

  const sized = sizeSwap({
    decision: md,
    policy: d.policy,
    hbarBalance: o.balances.hbar,
    swappedToday: swappedOn(d.store.load(), dayOf(now)),
    oraclePrice: o.oracle?.price ?? null,
    signalPrice: o.signal?.price ?? null,
  });
  r.sized = sized;
  const modelLine = `${md.action}${md.action === "SWAP" ? ` ${md.hbarIn} HBAR` : ""} by ${decided.model}: ${md.reason}`;

  if (sized.action === "HOLD") {
    r.outcome = "HOLD";
    r.summary = md.action === "HOLD" ? `HOLD: ${md.reason}` : `HOLD (code): ${sized.reason}`;
    const why = md.action === "HOLD" ? modelLine : `${modelLine} | code: ${sized.reason}`;
    await record(d, r, { candidates: candidates(o.signal), chosen: "HOLD", reason: `${why}. ${factsLine(o.facts)}` });
    return r;
  }

  if (sized.action === "PENDING") {
    const q = await poolMin(d, o.oracle!, sized.amountIn, now);
    r.minOut = q ?? undefined;
    r.outcome = "PENDING";
    r.summary = `PENDING: ${hb(sized.amountIn)} HBAR needs approval: pnpm treasury:approve ${id}`;
    await record(d, r, {
      candidates: candidates(o.signal),
      chosen: `PENDING ${hb(sized.amountIn)} HBAR`,
      reason: `${modelLine} | code: ${sized.notes.join("; ")}; awaiting human approval (pnpm treasury:approve ${id}). ${factsLine(o.facts)}`,
    });
    if (execute) {
      const s = d.store.load();
      s.pending[id] = {
        id,
        createdAt: now.toISOString(),
        amountIn: sized.amountIn.toString(),
        model: decided.model,
        modelReason: md.reason,
        decisionSeq: r.decisions.at(-1)?.seq,
        status: "PENDING",
      };
      d.store.save(s);
    }
    return r;
  }

  return swapStage(d, r, { amountIn: sized.amountIn, oracle: o.oracle!, signal: o.signal, modelLine, notes: sized.notes, factsLine: factsLine(o.facts), now });
}

async function poolMin(d: CycleDeps, oracle: OraclePrice, amountIn: bigint, now: Date): Promise<MinOut | null> {
  try {
    const q = await d.chain.quote({ amountIn, minOut: 0n, recipient: d.evmAddress, deadline: Math.floor(now.getTime() / 1000) + 300 });
    return minOutFor({ amountIn, oraclePrice: oracle.price, poolOut: q.amountOut, slippageBps: d.policy.slippageBps, maxPoolGapBps: d.policy.maxPoolGapBps });
  } catch {
    return null;
  }
}

interface SwapCtx {
  amountIn: bigint;
  oracle: OraclePrice;
  signal: BoughtSignal | null;
  modelLine: string;
  notes: string[];
  factsLine: string;
  now: Date;
  approvedFrom?: PendingSwap;
}

/** Fresh quote and minimum, Naysayer, decision on HCS, swap, result on HCS. */
async function swapStage(d: CycleDeps, r: CycleReport, c: SwapCtx): Promise<CycleReport> {
  const log = d.log ?? (() => {});
  const approval = c.approvedFrom ? ` | approved by operator (pending decision ${c.approvedFrom.id}${c.approvedFrom.decisionSeq ? ` #${c.approvedFrom.decisionSeq}` : ""})` : "";

  let quote;
  try {
    quote = await d.chain.quote({ amountIn: c.amountIn, minOut: 0n, recipient: d.evmAddress, deadline: Math.floor(c.now.getTime() / 1000) + 300 });
  } catch (e) {
    r.outcome = "HOLD";
    r.summary = `HOLD (code): no pool quote for ${hb(c.amountIn)} HBAR (${(e as Error).message})`;
    await record(d, r, { candidates: candidates(c.signal), chosen: "HOLD", reason: `${c.modelLine} | code: ${r.summary}${approval}. ${c.factsLine}` });
    return r;
  }
  const m = minOutFor({ amountIn: c.amountIn, oraclePrice: c.oracle.price, poolOut: quote.amountOut, slippageBps: d.policy.slippageBps, maxPoolGapBps: d.policy.maxPoolGapBps });
  r.minOut = m;
  if (!m.ok) {
    r.outcome = "HOLD";
    r.summary = `HOLD (code): ${m.reason}`;
    await record(d, r, { candidates: candidates(c.signal), chosen: "HOLD", reason: `${c.modelLine} | code: ${m.reason}${approval}. ${c.factsLine}` });
    return r;
  }

  const intent = swapIntent({
    pair: "HBAR-USDC",
    swapRef: { price: c.oracle.price, source: "chainlink" },
    slippageBps: d.policy.slippageBps,
    amountIn: c.amountIn,
    minAmountOut: m.minOut,
    memo: `Interchange treasury: ${c.modelLine}`.slice(0, 280),
    now: c.now,
  });
  r.intent = intent;
  const plan = `${hb(c.amountIn)} HBAR -> min ${fmtUsdc(m.minOut)} USDC (pool ${fmtUsdc(quote.amountOut)}, oracle floor ${fmtUsdc(m.floor)})`;

  if (r.mode !== "execute" || !d.buy) {
    r.outcome = "WOULD_SWAP";
    r.summary = `would ask Naysayer and swap ${plan}`;
    r.decisions.push({ chosen: `SWAP ${hb(c.amountIn)} HBAR` });
    return r;
  }

  const naysayerEns = d.naysayerEns ?? "naysayer.interchange.eth";
  const listed = d.sellers().find((s) => s.ens === naysayerEns);
  const naysayer = (await d.resolve?.(naysayerEns).catch(() => null)) ?? listed;
  if (!naysayer) {
    r.outcome = "HOLD";
    r.summary = `HOLD (code): ${naysayerEns} not found`;
    await record(d, r, { candidates: candidates(c.signal), chosen: "HOLD", reason: `${c.modelLine} | code: ${r.summary}. ${c.factsLine}` });
    return r;
  }
  const ruling = await askNaysayer({ seller: naysayer, intent, buy: d.buy, onPurchase: (s, br) => d.onPurchase?.(r.id, s, br) });
  r.ruling = ruling;
  if (!ruling.granted) {
    r.outcome = "DENIED";
    r.summary = `DENIED: ${rulingLine(ruling)}`;
    await record(d, r, {
      candidates: candidates(c.signal, ruling, naysayer),
      chosen: "DENIED",
      reason: `${rulingLine(ruling)} | ${plan} not sent | ${c.modelLine}${approval}. ${c.factsLine}`,
    });
    return r;
  }

  // The decision is on HCS before the swap is sent.
  await record(d, r, {
    candidates: candidates(c.signal, ruling, naysayer),
    chosen: `SWAP ${hb(c.amountIn)} HBAR`,
    reason: `${rulingLine(ruling)} | ${plan} | ${c.modelLine}${c.notes.length ? ` | code: ${c.notes.join("; ")}` : ""}${approval}. ${c.factsLine}`,
  });

  if (!d.executor) throw new Error("no swap executor configured");
  const gas = Math.min(1_500_000, Math.max(400_000, Math.ceil((quote.gas ?? 800_000) * 1.3)));
  log(`swapping ${plan} with gas ${gas}`);
  const s = await d.executor.swap({ amountIn: c.amountIn, minOut: BigInt(intent.minAmountOut), recipient: d.evmAddress, deadline: intent.deadline, gas });
  r.swap = {
    txId: s.txId,
    status: s.status,
    amountOut: s.amountOut?.toString(),
    consensusTimestamp: s.consensusTimestamp,
    hashscan: s.consensusTimestamp ? `https://hashscan.io/testnet/transaction/${s.consensusTimestamp}` : undefined,
  };
  if (s.ok) {
    const st = d.store.load();
    const day = dayOf(c.now);
    st.days[day] = (swappedOn(st, day) + c.amountIn).toString();
    if (c.approvedFrom) st.pending[c.approvedFrom.id] = { ...c.approvedFrom, status: "SWAPPED", closedAt: new Date().toISOString(), note: s.txId };
    d.store.save(st);
  }
  r.outcome = s.ok ? "SWAPPED" : "FAILED";
  r.summary = s.ok
    ? `SWAPPED ${hb(c.amountIn)} HBAR for ${s.amountOut !== undefined ? fmtUsdc(s.amountOut) : "?"} USDC in ${s.txId}`
    : `FAILED: swap ${s.txId} ended ${s.status}${s.error ? ` (${s.error.slice(0, 160)})` : ""}`;
  await record(d, r, {
    candidates: [],
    chosen: s.ok ? "SWAPPED" : "FAILED",
    reason: `${r.summary}; min ${fmtUsdc(BigInt(intent.minAmountOut))} USDC; tx ${s.txId}${s.consensusTimestamp ? ` at ${s.consensusTimestamp}` : ""}; ruling ${ruling.hcsSeq ? `#${ruling.hcsSeq}` : ruling.id ?? "-"}`,
  });
  return r;
}

/** Executes a swap that was left PENDING, after a human approved it. Caps, quote and Naysayer run again. */
export async function approvePending(d: CycleDeps, pendingId: string, opts: { maxAgeH?: number } = {}): Promise<CycleReport> {
  const now = d.now?.() ?? new Date();
  const st = d.store.load();
  const p = st.pending[pendingId];
  if (!p) throw new Error(`no pending swap ${pendingId}`);
  if (p.status !== "PENDING") throw new Error(`${pendingId} is ${p.status}, not PENDING`);
  const r: CycleReport = { id: pendingId, mode: "execute", outcome: "HOLD", summary: "", decisions: [] };
  const close = (status: PendingSwap["status"], note: string) => {
    const s = d.store.load();
    s.pending[pendingId] = { ...p, status, closedAt: now.toISOString(), note };
    d.store.save(s);
  };
  if (now.getTime() - Date.parse(p.createdAt) > (opts.maxAgeH ?? 24) * 3_600_000) {
    close("EXPIRED", "approval came too late");
    throw new Error(`${pendingId} is older than ${opts.maxAgeH ?? 24} h; run a new cycle`);
  }

  const [balances, oracle] = await Promise.all([d.balances(), d.chain.chainlink().catch(() => null)]);
  const md: ModelDecision = { action: "SWAP", hbarIn: tinybarToHbar(BigInt(p.amountIn)), reason: p.modelReason };
  const sized = sizeSwap({
    decision: md,
    policy: d.policy,
    hbarBalance: balances.hbar,
    swappedToday: swappedOn(st, dayOf(now)),
    oraclePrice: oracle?.price ?? null,
    signalPrice: null,
    approved: true,
  });
  r.sized = sized;
  const modelLine = `SWAP ${md.hbarIn} HBAR by ${p.model}: ${p.modelReason}`;
  const usdcBal = balances.tokens[d.usdc ?? TESTNET.usdc] ?? 0n;
  const facts = `bal ${tinybarToHbar(balances.hbar).toFixed(2)} HBAR / ${usdcNum(usdcBal)} USDC; HBAR/USD chainlink ${oracle?.price ?? "-"}`;
  if (sized.action !== "SWAP") {
    const why = sized.action === "HOLD" ? sized.reason : "still pending";
    r.summary = `HOLD (code): ${why}`;
    await record(d, r, { candidates: [], chosen: "HOLD", reason: `${modelLine} | approved, but code: ${why}. ${facts}` });
    close("HELD", why);
    return r;
  }
  const out = await swapStage(d, r, { amountIn: sized.amountIn, oracle: oracle!, signal: null, modelLine, notes: sized.notes, factsLine: facts, now, approvedFrom: p });
  if (out.outcome !== "SWAPPED") close(out.outcome === "DENIED" ? "DENIED" : out.outcome === "FAILED" ? "FAILED" : "HELD", out.summary);
  return out;
}

