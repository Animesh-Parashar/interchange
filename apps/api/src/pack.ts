// Router wiring for the API: catalogue (ENS over the seed list), probe loop, categories,
// and the paid POST /pack/pretrade route.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Context, Handler } from "hono";
import { z } from "zod";
import type { Decision, Seller, TapeEntry } from "@ix/shared";
import { QuoteError, orderIdOf, type Paywall } from "@ix/payin";
import { adapterFor, buy, type BuyOptions, type BuyRequest, type BuyResult, type CapTable } from "@ix/payout";
import {
  Catalogue,
  OrderRate,
  PackError,
  ProbeBook,
  categorise,
  composePack,
  createProber,
  emitDecision,
  groqClassifier,
  loadCategories,
  marginParamsFromEnv,
  planPack,
  requestFor,
  saveCategories,
  type CatalogueEntry,
  type CategoryCache,
  type DecisionSink,
  type PlanResult,
  type RequestContext,
  type Treasury,
  mirrorTreasury,
  staticTreasury,
} from "@ix/router";
import { ensRouter, type SellerResolver } from "@ix/ens";
import { mirrorChain } from "@ix/treasury";

export const CATEGORIES_PATH = fileURLToPath(new URL("../data/categories.json", import.meta.url));
const PROBE_BOOK_PATH = fileURLToPath(new URL("../../../.data/probes.json", import.meta.url));

/** Router-side ENS operations; absent when no router key is configured. */
export interface EnsOps {
  setRouterRecords(label: string, records: Record<string, string>): Promise<string>;
  pruneSeller(label: string): Promise<string>;
  relist(label: string, seller: Seller): Promise<string | undefined>;
}

export interface RouterRuntimeOptions {
  seed: () => Seller[];
  /** ENS lookup with raw records; without it the catalogue is the seed list. */
  resolve?: (ens: string) => Promise<{ seller: Seller; resolver: string; agentContext?: string } | null>;
  ensOps?: EnsOps;
  treasury: Treasury;
  /** Upstream purchase options (signer, caps); without them paid work is disabled. */
  buyOptions?: BuyOptions;
  caps: CapTable;
  tape: TapeEntry[];
  onDecision?: DecisionSink;
  /** Every upstream purchase attempt with its order id (the ledger records COST/LOSS lines from it). */
  onUpstream?: (orderId: string, seller: Seller, r: BuyResult) => void;
  routerAccount?: string;
  usdcToken?: string;
  env?: Record<string, string | undefined>;
  buyFn?: typeof buy;
  probeBookPath?: string | null;
  categoriesPath?: string;
  /** Reference HBAR/USD for the swap intent's minimum output (Chainlink on Hedera); falls back to the network rate. */
  swapRef?: () => Promise<{ price: number; source: string } | null>;
}

const flag = (v: string | undefined, d = false) => (v === undefined || v === "" ? d : /^(1|on|true|yes)$/i.test(v.trim()));

export function createRouterRuntime(o: RouterRuntimeOptions) {
  const env = o.env ?? process.env;
  const usdc = o.usdcToken ?? env.USDC_TOKEN_ID ?? "0.0.429274";
  const categoriesPath = o.categoriesPath ?? CATEGORIES_PATH;
  let categories: CategoryCache = loadCategories(categoriesPath);
  const book = new ProbeBook(o.probeBookPath === null ? undefined : (o.probeBookPath ?? PROBE_BOOK_PATH));
  const catalogue = new Catalogue({ seed: o.seed, resolve: o.resolve, book, categories: () => categories });
  const doBuy = o.buyFn ?? buy;
  const orders = new OrderRate();
  const margin = marginParamsFromEnv(env);
  const prefer = (env.PACK_PREFER ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const sample = () => o.seed().find((s) => s.ens.startsWith("spread-divergence."))?.endpoint;
  const ctxFor = (over: Partial<RequestContext> = {}): RequestContext => ({
    pair: "HBAR-USDC",
    account: o.routerAccount,
    sampleSellerUrl: sample(),
    slippageBps: Number(env.PACK_SLIPPAGE_BPS ?? 50),
    ...over,
  });

  const prober = createProber({
    catalogue,
    book,
    requestFor: (s) => requestFor(s, ctxFor()),
    ...(o.buyOptions
      ? {
          buy: async (s: Seller, req: BuyRequest) => {
            const r = await doBuy(s, req, o.buyOptions!);
            notify(o.onUpstream, `probe_${new Date().toISOString().slice(0, 10)}_${s.ens.split(".")[0]}`, s, r);
            return r;
          },
        }
      : {}),
    paidProbes: flag(env.PAID_PROBES),
    pruneOnchain: flag(env.PRUNE_ONCHAIN),
    ...(o.ensOps && flag(env.ENS_RELIABILITY_WRITES, true)
      ? { writeRecords: (label: string, r: Record<string, string>) => o.ensOps!.setRouterRecords(label, r) }
      : {}),
    ...(o.ensOps
      ? {
          prune: (label: string) => o.ensOps!.pruneSeller(label),
          readmit: (e: CatalogueEntry) => o.ensOps!.relist(e.label, e.seller),
        }
      : {}),
    ensWriteEveryMs: Number(env.ENS_RELIABILITY_WRITE_MIN ?? 360) * 60_000,
    onDecision: o.onDecision,
  });

  /** Classify sellers whose description or agent-context changed since their cached verdict. */
  async function refreshCategories(log = (m: string) => console.log(`categorise: ${m}`)) {
    const key = env.GROQ_API_KEY;
    if (!key) return { changed: [], failed: [] };
    const classify = groqClassifier({ apiKey: key, baseUrl: env.GROQ_BASE_URL, model: env.GROQ_MODEL });
    const inputs = catalogue.list().map((e) => ({
      ens: e.seller.ens,
      name: e.seller.name,
      endpoint: e.seller.endpoint,
      method: e.seller.method,
      description: e.probe?.description,
      agentContext: e.source.kind === "ens" ? e.source.agentContext : undefined,
    }));
    const r = await categorise(inputs, categories, classify, { log });
    if (r.changed.length) {
      categories = r.cache;
      saveCategories(categoriesPath, categories);
    }
    for (const f of r.failed) log(`${f.ens} failed: ${f.error}`);
    return r;
  }

  const perCallCap = Object.fromEntries(Object.entries(o.caps).map(([asset, c]) => [asset, c.perCall]));

  async function plan(orderId: string, body: PackBody): Promise<PlanResult> {
    const [balances, hbarUsd] = await Promise.all([o.treasury.balances(), o.treasury.hbarUsd()]);
    const ctx = ctxFor({ pool: body.pool, hbarUsd });
    return planPack(
      orderId,
      catalogue.list(),
      {
        balances,
        hbarUsd,
        usdcToken: usdc,
        perCallCap,
        cannotServe: (e) => {
          const p = adapterFor(e.seller).prepare(e.seller, requestFor(e.seller, ctx));
          return "error" in p ? p.error : null;
        },
      },
      { params: margin, input: { hbarBalance: balances.hbar, ordersLastHour: orders.count() } },
      { prefer },
    );
  }

  return { catalogue, book, prober, refreshCategories, plan, orders, margin, ctxFor, doBuy, hbarUsd: () => o.treasury.hbarUsd(),
    swapRef: () => (o.swapRef ? o.swapRef().catch(() => null) : Promise.resolve(null)),
  };
}

export type RouterRuntime = ReturnType<typeof createRouterRuntime>;

export const PackBody = z.object({
  pair: z.literal("HBAR-USDC").default("HBAR-USDC"),
  pool: z
    .string()
    .regex(/^(0x[0-9a-fA-F]{40}|\d+\.\d+\.\d+)$/, "pool must be an EVM address or a Hedera id")
    .optional(),
});
export type PackBody = z.infer<typeof PackBody>;

/** Public catalogue: listings with where they were read from, category verdicts and probe results. */
export function catalogueView(rt: RouterRuntime) {
  const sellers = rt.catalogue
    .list()
    .filter((e) => e.seller.status !== "pruned")
    .map((e) => ({
      ...e.seller,
      label: e.label,
      team: e.team,
      listedCategory: e.listedCategory,
      categorySource: e.categorySource,
      ...(e.categoryReason ? { categoryReason: e.categoryReason } : {}),
      source: e.source,
      ...(e.probe ? { probe: e.probe } : {}),
    }));
  const onEns = sellers.filter((s) => s.source.kind === "ens").length;
  return { count: sellers.length, onEns, refreshedAt: rt.catalogue.lastRefresh, sellers };
}

const QUOTE_TTL_MS = 120_000;

/**
 * POST /pack/pretrade. The quote is the three parts' cost plus the margin, in HBAR. The handler buys the parts
 * from three teams in parallel and answers 502 (buyer not charged) if a part cannot be delivered even after
 * one substitution. Buyer leg and upstream legs share the paywall's order id (the buyer's payment-identifier
 * when sent), on the tape, in the ledger and in every decision.
 */
export function packRoute(rt: RouterRuntime, paywall: Paywall, o: Pick<RouterRuntimeOptions, "tape" | "onDecision" | "onUpstream" | "buyOptions">): Handler {
  const quotes = new Map<string, { at: number; plan: PlanResult }>();
  const perRequest = new WeakMap<Request, { orderId: string; plan: PlanResult; body: PackBody }>();

  const readBody = async (c: Context): Promise<PackBody> => {
    let raw: unknown = {};
    const text = await c.req.text();
    if (text.trim()) {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new QuoteError("body must be JSON", 400);
      }
    }
    const parsed = PackBody.safeParse(raw);
    if (!parsed.success) throw new QuoteError(parsed.error.issues.map((i) => i.message).join("; "), 400);
    return parsed.data;
  };

  const withOrderId = (p: PlanResult, orderId: string): PlanResult =>
    p.ok
      ? { ok: true, plan: { ...p.plan, orderId, decisions: p.plan.decisions.map((d) => ({ ...d, orderId })) } }
      : { ...p, decision: { ...p.decision, orderId } };

  const planFor = async (c: Context) => {
    const hit = perRequest.get(c.req.raw);
    if (hit) return hit;
    const body = await readBody(c);
    const paid = Boolean(c.req.header("payment-signature") ?? c.req.header("x-payment"));
    // The paywall assigns the order id after pricing; decisions are re-keyed to it in the handler.
    const orderId = orderIdOf(c) ?? `quote_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    // Reuse a recent quote for the same body so the paid retry is priced exactly like the 402.
    const key = JSON.stringify(body);
    const cached = quotes.get(key);
    let p: PlanResult;
    if (cached && Date.now() - cached.at < QUOTE_TTL_MS) {
      p = withOrderId(cached.plan, orderId);
    } else {
      p = await rt.plan(orderId, body);
      quotes.set(key, { at: Date.now(), plan: p });
      if (!p.ok && !paid) await emitDecision(o.onDecision, p.decision);
    }
    if (!p.ok && paid) await emitDecision(o.onDecision, p.decision);
    const v = { orderId, plan: p, body };
    perRequest.set(c.req.raw, v);
    return v;
  };

  return paywall.paid({
    route: "POST /pack/pretrade",
    description: "Pre-trade pack for an HBAR-USDC swap: a price signal, a risk ruling and a pool-health report from three different teams",
    price: async (c) => {
      const { plan } = await planFor(c);
      if (!plan.ok) throw new QuoteError(`refused: ${plan.reason}`, 409);
      return { amount: plan.plan.quote.quote.toString(), asset: "HBAR" };
    },
    handler: async (c) => {
      const quoted = await planFor(c);
      const orderId = orderIdOf(c) ?? quoted.orderId;
      const plan = withOrderId(quoted.plan, orderId);
      const body = quoted.body;
      if (!plan.ok) return c.json({ error: plan.reason, orderId }, 409);
      if (!o.buyOptions) return c.json({ error: "upstream purchases not configured", orderId }, 503);
      const p = plan.plan;
      quotes.clear(); // the next buyer gets a fresh quote
      const decisions: Decision[] = [];
      for (const d of p.decisions) decisions.push(await emitDecision(o.onDecision, d));
      const [hbarUsd, swapRef] = await Promise.all([rt.hbarUsd(), rt.swapRef()]);
      const ctx = rt.ctxFor({ pool: body.pool, hbarUsd, swapRef });
      try {
        const r = await composePack({
          plan: p,
          budget: p.quote.quote - rt.margin.feeReserve - rt.margin.minProfit,
          requestFor: (s) => requestFor(s, ctx),
          buy: (s, req) => rt.doBuy(s, req, o.buyOptions!),
          onDecision: o.onDecision,
          onAttempt: ({ seller, result }) => {
            tapeBuy(o.tape, orderId, seller, result);
            notify(o.onUpstream, orderId, seller, result);
          },
        });
        rt.orders.record();
        decisions.push(...r.decisions);
        return c.json({
          orderId,
          pair: body.pair,
          ...(body.pool ? { pool: body.pool } : {}),
          quote: { amount: p.quote.quote.toString(), asset: "HBAR" },
          cost: { planned: p.quote.cost.toString(), paid: r.cost.toString(), asset: "HBAR" },
          margin: { bps: p.quote.bps, amount: p.quote.margin.toString(), asset: "HBAR" },
          parts: r.parts.map((x) => ({
            category: x.category,
            seller: x.seller,
            name: x.name,
            body: x.body,
            txId: x.txId ?? null,
            amount: x.amount,
            asset: x.asset,
            latencyMs: x.latencyMs,
            substitute: x.substitute,
          })),
          decisions,
        });
      } catch (e) {
        if (e instanceof PackError) {
          return c.json({ error: e.message, orderId, failures: e.failures, decisions: [...decisions, ...e.decisions] }, 502);
        }
        throw e;
      }
    },
  });
}

/** Router wiring from the environment: ENS reader/writer, mirror treasury, probe schedule. */
export function routerFromEnv(o: {
  seed: () => Seller[];
  tape: TapeEntry[];
  resolver?: SellerResolver;
  buyOptions?: BuyOptions;
  caps: CapTable;
  onDecision?: DecisionSink;
  onUpstream?: RouterRuntimeOptions["onUpstream"];
}) {
  const env = process.env;
  const account = env.HEDERA_ACCOUNT_ID;
  const ens = env.ENS_ROUTER_PRIVATE_KEY && env.SEPOLIA_RPC_URL ? ensRouter() : undefined;
  const ensOps: EnsOps | undefined = ens && {
    setRouterRecords: (label, records) => ens.setRouterRecords(label, records),
    pruneSeller: (label) => ens.pruneSeller(label),
    relist: async (label, seller) => (await ens.createSellerSubname(label, seller)).txs.register,
  };
  const resolver = o.resolver;
  const rt = createRouterRuntime({
    seed: o.seed,
    ...(resolver
      ? {
          resolve: async (name: string) => {
            const r = await resolver.resolveDetailed(name);
            return r && { seller: r.seller, resolver: r.resolver, agentContext: r.records.text["agent-context"] };
          },
        }
      : {}),
    ensOps,
    treasury: account ? mirrorTreasury(account) : staticTreasury({}),
    buyOptions: o.buyOptions,
    caps: o.caps,
    tape: o.tape,
    onDecision: o.onDecision,
    onUpstream: o.onUpstream,
    routerAccount: account,
    swapRef: chainlinkRef(),
  });
  const intervalMs = Math.max(1, Number(env.PROBE_INTERVAL_MIN ?? 60)) * 60_000;
  const run = async () => {
    await rt.prober.runOnce();
    await rt.refreshCategories();
  };
  const runSafely = () => void run().catch((e) => console.warn(`probe run failed: ${(e as Error).message}`));
  return {
    rt,
    catalogue: () => catalogueView(rt),
    pack: (paywall: Paywall) => packRoute(rt, paywall, o),
    start() {
      rt.catalogue.refresh().catch((e) => console.warn(`catalogue refresh failed: ${(e as Error).message}`));
      setTimeout(runSafely, 10_000).unref();
      setInterval(runSafely, intervalMs).unref();
      console.log(
        `router: probes every ${intervalMs / 60_000} min, paid probes ${flag(env.PAID_PROBES) ? "on" : "off"}, ` +
          `on-chain prune ${flag(env.PRUNE_ONCHAIN) ? "on" : "off"}, ENS reliability writes ${ensOps && flag(env.ENS_RELIABILITY_WRITES, true) ? "on" : "off"}`,
      );
    },
  };
}

/** Chainlink HBAR/USD on Hedera, read through the mirror node and cached for a minute. */
function chainlinkRef(): () => Promise<{ price: number; source: string } | null> {
  const chain = mirrorChain();
  let hit: { at: number; v: { price: number; source: string } } | null = null;
  return async () => {
    if (hit && Date.now() - hit.at < 60_000) return hit.v;
    const o = await chain.chainlink();
    hit = { at: Date.now(), v: { price: o.price, source: "chainlink" } };
    return hit.v;
  };
}

function notify(hook:RouterRuntimeOptions["onUpstream"], orderId: string, seller: Seller, r: BuyResult) {
  try {
    hook?.(orderId, seller, r);
  } catch (e) {
    console.error("router: upstream hook failed", e);
  }
}

function tapeBuy(tape: TapeEntry[], orderId: string, seller: Seller, r: BuyResult) {
  if (!r.txId) return;
  tape.push({
    ts: new Date().toISOString(),
    orderId,
    kind: r.ok ? "FILL" : "FAIL",
    side: "buy",
    ens: seller.ens,
    amount: r.amount,
    asset: r.asset,
    txId: r.txId,
  });
}
