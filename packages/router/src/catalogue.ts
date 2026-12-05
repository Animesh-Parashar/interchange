// The router's view of its sellers: listings read from ENS (falling back to the seed list),
// with the router's own category verdicts and probe history laid over them.
import type { Category, Seller } from "@ix/shared";
import { sellerLabel } from "@ix/payout";
import { successRate, type ProbeBook, type ProbeRecord } from "./book.ts";
import { teamOf } from "./team.ts";

export type ListingSource =
  | { kind: "ens"; resolver: string; readAt: string; agentContext?: string }
  | { kind: "seed"; reason: string; readAt: string };

export interface CatalogueEntry {
  label: string;
  team: string;
  /** Listing with the router's category and reliability applied. */
  seller: Seller;
  /** Category as listed (ix.category / seed). */
  listedCategory: Category;
  categorySource: "llm" | "listing";
  categoryReason?: string;
  source: ListingSource;
  probe?: Pick<ProbeRecord, "lastCheckAt" | "lastStatus" | "lastReason" | "latencyMs" | "paid" | "description">;
}

export interface CategoryVerdictView {
  category: Category;
  reason: string;
}

export interface CatalogueOptions {
  /** Seed listings; their names are the ones looked up on ENS. */
  seed: () => Seller[];
  /** ENS lookup. Without it every entry comes from the seed list. */
  resolve?: (ensName: string) => Promise<{ seller: Seller; resolver: string; agentContext?: string } | null>;
  /** Extra ENS names to list that are not in the seed. */
  extraNames?: string[];
  categories?: () => Record<string, CategoryVerdictView>;
  book?: ProbeBook;
  now?: () => Date;
}

type BaseEntry = { listing: Seller; source: ListingSource };

export class Catalogue {
  private base = new Map<string, BaseEntry>();
  private refreshing: Promise<void> | null = null;
  lastRefresh: string | null = null;

  constructor(private readonly opts: CatalogueOptions) {
    for (const s of opts.seed()) {
      this.base.set(s.ens, { listing: s, source: { kind: "seed", reason: "not read from ENS yet", readAt: new Date(0).toISOString() } });
    }
  }

  /** Re-read every listing from ENS. A name that no longer resolves keeps its seed listing, marked as such. */
  refresh(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const now = (this.opts.now ?? (() => new Date()))().toISOString();
    const seed = new Map(this.opts.seed().map((s) => [s.ens, s]));
    const names = [...new Set([...seed.keys(), ...(this.opts.extraNames ?? [])])];
    const resolve = this.opts.resolve;
    await Promise.all(
      names.map(async (ens) => {
        const fallback = seed.get(ens) ?? this.base.get(ens)?.listing;
        if (!resolve) {
          if (fallback) this.base.set(ens, { listing: fallback, source: { kind: "seed", reason: "ENS not configured", readAt: now } });
          return;
        }
        try {
          const r = await resolve(ens);
          if (r) {
            const source: ListingSource = { kind: "ens", resolver: r.resolver, readAt: now };
            if (r.agentContext) source.agentContext = r.agentContext;
            this.base.set(ens, { listing: r.seller, source });
            this.opts.book?.ensure(ens, r.seller.reliability);
          } else if (fallback) {
            this.base.set(ens, { listing: fallback, source: { kind: "seed", reason: "no live subname on ENS", readAt: now } });
          }
        } catch (e) {
          // RPC trouble: keep whatever we had.
          const prev = this.base.get(ens);
          if (!prev && fallback) {
            this.base.set(ens, { listing: fallback, source: { kind: "seed", reason: `ENS read failed: ${(e as Error).message.slice(0, 80)}`, readAt: now } });
          }
        }
      }),
    );
    this.lastRefresh = now;
  }

  list(): CatalogueEntry[] {
    return [...this.base.keys()].map((ens) => this.get(ens)!).filter(Boolean);
  }

  get(ens: string): CatalogueEntry | undefined {
    const b = this.base.get(ens.toLowerCase());
    if (!b) return undefined;
    const s = b.listing;
    const verdict = this.opts.categories?.()[s.ens];
    const rec = this.opts.book?.get(s.ens);
    const reliability = rec
      ? { probes: rec.probes, success: successRate(rec), lastOk: rec.lastOk, consecutiveFails: rec.consecutiveFails }
      : s.reliability;
    const status: Seller["status"] = rec?.pruned
      ? "pruned"
      : rec && rec.consecutiveFails > 0
        ? "probation"
        : reliability.probes > 0
          ? "live"
          : "unverified";
    const entry: CatalogueEntry = {
      label: sellerLabel(s),
      team: teamOf(s),
      seller: { ...s, category: verdict?.category ?? s.category, reliability, status },
      listedCategory: s.category,
      categorySource: verdict ? "llm" : "listing",
      source: b.source,
    };
    if (verdict) entry.categoryReason = verdict.reason;
    if (rec) {
      entry.probe = {
        lastCheckAt: rec.lastCheckAt,
        lastStatus: rec.lastStatus,
        lastReason: rec.lastReason,
        latencyMs: rec.latencyMs,
        paid: rec.paid,
        description: rec.description,
      };
    }
    return entry;
  }

  /** Listings only, for code that wants plain sellers. */
  sellers(): Seller[] {
    return this.list().map((e) => e.seller);
  }
}
