// Seller selection per category.
//
//   score = 0.5 * reliability + 0.3 * price + 0.2 * freshness          (each term in 0..1)
//
//   reliability = (passes + 1) / (probes + 2)       smoothed pass rate; an unprobed seller starts at 0.5
//   price       = cheapest cost in the category / this seller's cost   (cost in tinybar, USDC converted
//                                                                        at the network HBAR/USD rate)
//   freshness   = 0.5 ^ (hours since last passing check / 6)           0 if it never passed
//
// Sellers that cannot be bought right now are excluded with a reason (pruned, unsupported asset,
// not enough balance in its asset, above the per-call cap, missing input). Ties break on lower cost.
import type { Candidate, Category, Decision } from "@ix/shared";
import { TINYBAR_PER_HBAR } from "@ix/shared";
import type { Balances } from "./balance.ts";
import type { CatalogueEntry } from "./catalogue.ts";
import { makeDecision } from "./decisions.ts";

export const WEIGHTS = { reliability: 0.5, price: 0.3, freshness: 0.2 } as const;
export const FRESHNESS_HALF_LIFE_H = 6;

export interface Scored {
  entry: CatalogueEntry;
  ens: string;
  team: string;
  /** Cost of one purchase in tinybar (converted for USDC sellers). */
  costTinybar: bigint;
  score: number;
  terms: { reliability: number; price: number; freshness: number };
}

export interface CategorySelection {
  category: Category;
  /** Buyable sellers, best first. */
  candidates: Scored[];
  excluded: { ens: string; reason: string }[];
}

export interface SelectContext {
  balances: Balances;
  /** US dollars per HBAR; USDC sellers are excluded without it. */
  hbarUsd: number | null;
  usdcToken: string;
  /** Per-call spend cap by asset, in the smallest unit. */
  perCallCap?: Record<string, bigint>;
  /** Returns a reason when the seller cannot serve this request (e.g. missing input). */
  cannotServe?: (e: CatalogueEntry) => string | null;
  now?: Date;
}

/** Tinybar per USDC base unit at `hbarUsd`, rounded up: units * 10^8 / (10^6 * hbarUsd). */
export function usdcToTinybar(units: bigint, hbarUsd: number): bigint {
  const scaled = BigInt(Math.round(hbarUsd * 1e8)); // USD per HBAR, 1e-8 precision
  const num = units * 100n * TINYBAR_PER_HBAR; // units * 10^8 / 10^6, then scaled by 10^8
  return (num + scaled - 1n) / scaled;
}

export function reliabilityTerm(r: { probes: number; success: number }): number {
  const probes = Math.max(0, r.probes);
  const passes = Math.round(probes * Math.min(1, Math.max(0, r.success)));
  return (passes + 1) / (probes + 2);
}

export function freshnessTerm(lastOk: string | null, now: Date): number {
  if (!lastOk) return 0;
  const t = new Date(lastOk).getTime();
  if (!Number.isFinite(t)) return 0;
  const hours = Math.max(0, (now.getTime() - t) / 3_600_000);
  return 0.5 ** (hours / FRESHNESS_HALF_LIFE_H);
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

export function selectCategory(entries: CatalogueEntry[], category: Category, ctx: SelectContext): CategorySelection {
  const now = ctx.now ?? new Date();
  const excluded: CategorySelection["excluded"] = [];
  const buyable: { entry: CatalogueEntry; cost: bigint }[] = [];
  for (const e of entries) {
    const s = e.seller;
    if (s.category !== category) continue;
    const exclude = (reason: string) => excluded.push({ ens: s.ens, reason });
    if (s.status === "pruned") {
      exclude("pruned");
      continue;
    }
    const price = BigInt(s.price);
    let cost: bigint;
    if (s.asset === "HBAR") {
      if (ctx.balances.hbar < price) {
        exclude("no HBAR balance");
        continue;
      }
      cost = price;
    } else if (s.asset === ctx.usdcToken) {
      if ((ctx.balances.tokens[ctx.usdcToken] ?? 0n) < price) {
        exclude("no USDC balance");
        continue;
      }
      if (!ctx.hbarUsd) {
        exclude("no HBAR/USD rate to price a USDC part");
        continue;
      }
      cost = usdcToTinybar(price, ctx.hbarUsd);
    } else {
      exclude(`unsupported asset ${s.asset}`);
      continue;
    }
    const cap = ctx.perCallCap?.[s.asset];
    if (cap === undefined && ctx.perCallCap) {
      exclude(`no spend cap for ${s.asset}`);
      continue;
    }
    if (cap !== undefined && price > cap) {
      exclude(`above per-call cap (${s.price} > ${cap} ${s.asset})`);
      continue;
    }
    const why = ctx.cannotServe?.(e);
    if (why) {
      exclude(why);
      continue;
    }
    buyable.push({ entry: e, cost });
  }

  const cheapest = buyable.reduce<bigint | null>((m, b) => (m === null || b.cost < m ? b.cost : m), null);
  const candidates = buyable
    .map(({ entry, cost }): Scored => {
      const terms = {
        reliability: reliabilityTerm(entry.seller.reliability),
        price: cheapest && cost > 0n ? Number(cheapest) / Number(cost) : 1,
        freshness: freshnessTerm(entry.seller.reliability.lastOk, now),
      };
      const score = WEIGHTS.reliability * terms.reliability + WEIGHTS.price * terms.price + WEIGHTS.freshness * terms.freshness;
      return {
        entry,
        ens: entry.seller.ens,
        team: entry.team,
        costTinybar: cost,
        score: round3(score),
        terms: { reliability: round3(terms.reliability), price: round3(terms.price), freshness: round3(terms.freshness) },
      };
    })
    .sort((a, b) => b.score - a.score || (a.costTinybar < b.costTinybar ? -1 : a.costTinybar > b.costTinybar ? 1 : 0) || a.ens.localeCompare(b.ens));
  return { category, candidates, excluded };
}

/**
 * One seller per category, all from different teams, maximising the summed score.
 * Searches the top `depth` candidates of each category. Null if no such assignment exists.
 */
export function pickDistinctTeams(selections: CategorySelection[], depth = 6): Scored[] | null {
  let best: { total: number; picks: Scored[] } | null = null;
  const walk = (i: number, picks: Scored[], teams: Set<string>, total: number) => {
    if (i === selections.length) {
      if (!best || total > best.total + 1e-9) best = { total, picks: [...picks] };
      return;
    }
    for (const c of selections[i]!.candidates.slice(0, depth)) {
      if (teams.has(c.team)) continue;
      teams.add(c.team);
      picks.push(c);
      walk(i + 1, picks, teams, total + c.score);
      picks.pop();
      teams.delete(c.team);
    }
  };
  walk(0, [], new Set(), 0);
  return (best as { picks: Scored[] } | null)?.picks ?? null;
}

export function toCandidate(s: Scored): Candidate {
  const r = s.entry.seller.reliability;
  const latency = s.entry.probe?.latencyMs;
  return {
    ens: s.ens,
    price: s.entry.seller.price,
    asset: s.entry.seller.asset,
    score: s.score,
    success: r.success,
    ...(latency !== undefined ? { latencyMs: latency } : {}),
  };
}

const explain = (s: Scored) =>
  `${s.ens} ${s.score} (R ${s.terms.reliability} P ${s.terms.price} F ${s.terms.freshness})`;

/** ROUTE decision for one category: the candidates considered, the one chosen and why. */
export function routeDecision(orderId: string, sel: CategorySelection, chosen: Scored | null, note: string, now?: Date): Decision {
  const top = sel.candidates.slice(0, 5);
  const skipped = sel.excluded.slice(0, 4).map((x) => `${x.ens.split(".")[0]}: ${x.reason}`);
  const reason = [
    `${sel.category}: ${note}`,
    chosen ? `chose ${explain(chosen)}` : "no seller chosen",
    skipped.length ? `skipped ${skipped.join("; ")}${sel.excluded.length > 4 ? ` (+${sel.excluded.length - 4} more)` : ""}` : "",
  ]
    .filter(Boolean)
    .join(". ");
  return makeDecision("ROUTE", orderId, top.map(toCandidate), chosen?.ens ?? null, reason, now);
}
