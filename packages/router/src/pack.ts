// The pre-trade pack: a price signal, a risk ruling and a pool-health report, bought from three
// different teams in parallel. A failed part is substituted once with the next seller in its
// category (different team, still within the quoted price); if that fails too, the order fails
// and the buyer is not charged.
import type { Category, Decision, Seller } from "@ix/shared";
import type { BuyRequest, BuyResult } from "@ix/payout";
import type { CatalogueEntry } from "./catalogue.ts";
import { emitDecision, makeDecision, type DecisionSink } from "./decisions.ts";
import { quoteOrder, type MarginInput, type MarginParams, type Quote } from "./pricing.ts";
import { deliverySchema } from "./probe.ts";
import {
  pickDistinctTeams,
  routeDecision,
  selectCategory,
  toCandidate,
  type CategorySelection,
  type Scored,
  type SelectContext,
} from "./select.ts";

export const PACK_CATEGORIES = ["price-signal", "risk", "pool-health"] as const satisfies readonly Category[];
export type PackCategory = (typeof PACK_CATEGORIES)[number];

/**
 * Added to a preferred seller's score when choosing the three parts (not shown in its score).
 * Larger than any score difference, so a buyable preferred seller is always taken unless it
 * would leave another category without a seller from a different team.
 */
export const PREFER_BONUS = 1;

export interface PackPlan {
  orderId: string;
  selections: CategorySelection[];
  /** One pick per category, in PACK_CATEGORIES order. */
  picks: Scored[];
  quote: Extract<Quote, { ok: true }>;
  /** ROUTE per category, then PRICE. */
  decisions: Decision[];
}

export type PlanResult = { ok: true; plan: PackPlan } | { ok: false; reason: string; decision: Decision };

export function planPack(
  orderId: string,
  entries: CatalogueEntry[],
  ctx: SelectContext,
  pricing: { params: MarginParams; input: MarginInput },
  opts: { prefer?: string[]; now?: Date } = {},
): PlanResult {
  const now = opts.now ?? ctx.now ?? new Date();
  const selections = PACK_CATEGORIES.map((c) => selectCategory(entries, c, { ...ctx, now }));
  const empty = selections.find((s) => s.candidates.length === 0);
  if (empty) {
    const reason = `no buyable ${empty.category} seller (${empty.excluded.map((x) => `${x.ens.split(".")[0]}: ${x.reason}`).join("; ") || "none listed"})`;
    return { ok: false, reason, decision: makeDecision("REFUSE", orderId, [], null, reason, now) };
  }
  const prefer = new Set(opts.prefer ?? []);
  const boosted = selections.map((s) => ({
    ...s,
    candidates: s.candidates
      .map((c) => ({ ...c, score: c.score + (prefer.has(c.ens) ? PREFER_BONUS : 0) }))
      .sort((a, b) => b.score - a.score),
  }));
  const boostedPicks = pickDistinctTeams(boosted);
  if (!boostedPicks) {
    const reason = "no three sellers from different teams cover price-signal, risk and pool-health";
    const all = selections.flatMap((s) => s.candidates.slice(0, 3).map(toCandidate));
    return { ok: false, reason, decision: makeDecision("REFUSE", orderId, all, null, reason, now) };
  }
  // Report the unboosted scores.
  const picks = boostedPicks.map((p, i) => selections[i]!.candidates.find((c) => c.ens === p.ens)!);
  const cost = picks.reduce((s, p) => s + p.costTinybar, 0n);
  const quote = quoteOrder(pricing.params, cost, pricing.input);
  const parts = picks.map((p) => `${p.ens} ${p.costTinybar}`).join(" + ");
  if (!quote.ok) {
    return {
      ok: false,
      reason: quote.reason,
      decision: makeDecision("REFUSE", orderId, picks.map(toCandidate), null, `${quote.reason}; parts ${parts} tinybar`, now),
    };
  }
  const decisions = [
    ...selections.map((s, i) =>
      routeDecision(orderId, s, picks[i]!, prefer.has(picks[i]!.ens) ? "preferred seller, best distinct-team assignment" : "best distinct-team assignment", now),
    ),
    makeDecision(
      "PRICE",
      orderId,
      picks.map(toCandidate),
      null,
      `quote ${quote.quote} tinybar = cost ${cost} (${parts}) + ${quote.reason} ${quote.margin}`,
      now,
    ),
  ];
  return { ok: true, plan: { orderId, selections, picks, quote, decisions } };
}

export interface PackPart {
  category: PackCategory;
  seller: string;
  name: string;
  body: unknown;
  txId?: string;
  amount: string;
  asset: string;
  latencyMs: number;
  substitute: boolean;
}

export interface PackFailure {
  category: PackCategory;
  seller: string;
  reason: string;
  txId?: string;
}

export class PackError extends Error {
  constructor(
    message: string,
    readonly decisions: Decision[],
    readonly failures: PackFailure[],
    readonly delivered: PackPart[],
  ) {
    super(message);
    this.name = "PackError";
  }
}

export interface ComposeOptions {
  plan: PackPlan;
  buy: (seller: Seller, req: BuyRequest) => Promise<BuyResult>;
  requestFor: (seller: Seller) => BuyRequest;
  /** Highest total upstream cost (tinybar) the order may reach, sunk failures included. */
  budget: bigint;
  onDecision?: DecisionSink;
  /** Every purchase attempt, paid or not (for the tape). */
  onAttempt?: (a: { category: PackCategory; seller: Seller; result: BuyResult; delivered: boolean }) => void;
  now?: () => Date;
}

export interface PackResult {
  orderId: string;
  parts: PackPart[];
  /** Upstream cost actually paid in tinybar (including any settled failure). */
  cost: bigint;
  decisions: Decision[];
}

const failReason = (r: BuyResult) =>
  r.refused ?? r.error ?? (r.ok ? "delivered no usable body" : `seller answered ${r.status}`);

/** Buys the plan's three parts in parallel, substituting each failed part at most once. */
export async function composePack(o: ComposeOptions): Promise<PackResult> {
  const { plan } = o;
  const now = o.now ?? (() => new Date());
  const decisions: Decision[] = [];
  const decide = async (d: Decision) => decisions.push(await emitDecision(o.onDecision, d));
  const teams = new Set(plan.picks.map((p) => p.team));
  const planned = new Map<PackCategory, bigint>(PACK_CATEGORIES.map((c, i) => [c, plan.picks[i]!.costTinybar]));
  let sunk = 0n;
  let paid = 0n;
  const failures: PackFailure[] = [];
  const delivered: PackPart[] = [];

  const attempt = async (category: PackCategory, pick: Scored, substitute: boolean) => {
    const seller = pick.entry.seller;
    const r = await o.buy(seller, o.requestFor(seller));
    const ok = r.ok && deliverySchema(r.body) !== null;
    const wasPaid = Boolean(r.txId) && r.amount !== "0";
    o.onAttempt?.({ category, seller, result: r, delivered: ok });
    return { r, ok, wasPaid };
  };

  const runCategory = async (category: PackCategory, i: number): Promise<PackPart> => {
    const sel = plan.selections[i]!;
    let pick = plan.picks[i]!;
    const tried = new Set<string>();
    for (let round = 0; ; round++) {
      tried.add(pick.ens);
      const { r, ok, wasPaid } = await attempt(category, pick, round > 0);
      if (wasPaid) paid += pick.costTinybar;
      if (ok) {
        const part: PackPart = {
          category,
          seller: pick.ens,
          name: pick.entry.seller.name,
          body: r.body,
          ...(r.txId ? { txId: r.txId } : {}),
          amount: r.amount,
          asset: r.asset,
          latencyMs: r.latencyMs,
          substitute: round > 0,
        };
        delivered.push(part);
        return part;
      }
      const why = failReason(r);
      failures.push({ category, seller: pick.ens, reason: why, ...(r.txId ? { txId: r.txId } : {}) });
      if (wasPaid) sunk += pick.costTinybar;
      planned.set(category, 0n);
      if (round >= 1) throw new Error(`${category}: substitute ${pick.ens} failed too (${why})`);

      // Substitute: next seller in this category from a team not already in the pack.
      const next = sel.candidates.find((c) => !tried.has(c.ens) && !teams.has(c.team));
      if (!next) {
        await decide(routeDecision(plan.orderId, sel, null, `${pick.ens} failed (${why}); no substitute from another team`, now()));
        throw new Error(`${category}: ${pick.ens} failed (${why}) and no substitute is available`);
      }
      const committed = [...planned.values()].reduce((a, b) => a + b, 0n) + sunk + next.costTinybar;
      if (committed > o.budget) {
        const reason = `substitute ${next.ens} for ${category} would lose money: committed ${committed} tinybar > budget ${o.budget} (after ${pick.ens} failed: ${why})`;
        await decide(makeDecision("REFUSE", plan.orderId, [toCandidate(next)], null, reason, now()));
        throw new Error(reason);
      }
      teams.add(next.team);
      planned.set(category, next.costTinybar);
      await decide(routeDecision(plan.orderId, sel, next, `substitute after ${pick.ens} failed (${why})`, now()));
      pick = next;
    }
  };

  const settled = await Promise.allSettled(PACK_CATEGORIES.map((c, i) => runCategory(c, i)));
  const errors = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected").map((s) => (s.reason as Error).message);
  if (errors.length) throw new PackError(errors.join("; "), decisions, failures, delivered);
  const parts = settled.map((s) => (s as PromiseFulfilledResult<PackPart>).value);
  return { orderId: plan.orderId, parts, cost: paid, decisions };
}
