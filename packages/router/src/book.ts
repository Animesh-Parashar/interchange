// Probe history per seller, kept in memory and optionally in a JSON file so restarts keep counts.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface PaidProbe {
  at: string;
  ok: boolean;
  txId?: string;
  latencyMs: number;
  /** Sorted top-level keys of the delivered JSON. */
  schema?: string[];
  schemaChanged?: boolean;
  reason?: string;
}

export interface ProbeRecord {
  ens: string;
  /** Checks run, including history read back from ENS. */
  probes: number;
  passes: number;
  consecutiveFails: number;
  lastOk: string | null;
  lastCheckAt?: string;
  lastStatus?: number;
  lastReason?: string;
  latencyMs?: number;
  /** Seller's own description from its 402 terms. */
  description?: string;
  paid?: PaidProbe;
  pruned: boolean;
  prunedAt?: string;
  prunedTx?: string;
  /** Last values written to ENS and when. */
  ensWrittenAt?: string;
  ensWritten?: { probes: string; success: string; lastOk: string };
}

export const successRate = (r: Pick<ProbeRecord, "probes" | "passes">) =>
  r.probes > 0 ? Math.round((r.passes / r.probes) * 1000) / 1000 : 0;

export class ProbeBook {
  private readonly m = new Map<string, ProbeRecord>();

  constructor(private readonly path?: string) {
    if (path && existsSync(path)) {
      try {
        const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, ProbeRecord>;
        for (const [k, v] of Object.entries(raw)) this.m.set(k, v);
      } catch (e) {
        console.warn(`probe history at ${path} unreadable, starting fresh: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  get(ens: string): ProbeRecord | undefined {
    return this.m.get(ens);
  }

  /** Record for `ens`, created from the history a listing already carries (e.g. ENS ix.probes / ix.success). */
  ensure(ens: string, history?: { probes: number; success: number; lastOk: string | null }): ProbeRecord {
    let r = this.m.get(ens);
    if (!r) {
      const probes = Math.max(0, Math.floor(history?.probes ?? 0));
      r = {
        ens,
        probes,
        passes: Math.round(probes * Math.min(1, Math.max(0, history?.success ?? 0))),
        consecutiveFails: 0,
        lastOk: history?.lastOk ?? null,
        pruned: false,
      };
      this.m.set(ens, r);
    }
    return r;
  }

  all(): ProbeRecord[] {
    return [...this.m.values()];
  }

  save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.m), null, 2));
    renameSync(tmp, this.path);
  }
}
