// Probe loop: an unpaid check of every seller on a schedule (it must answer 402 with the listed
// price and payTo), plus at most one paid probe per cheap HBAR seller per day when enabled.
// Results feed the selection scores, are written to ENS in batches, and drive prune/readmit.
import type { Seller } from "@ix/shared";
import {
  adapterFor,
  parsePaymentRequired,
  selectRequirement,
  type BuyRequest,
  type BuyResult,
} from "@ix/payout";
import { successRate, type ProbeBook, type ProbeRecord } from "./book.ts";
import type { Catalogue, CatalogueEntry } from "./catalogue.ts";
import { emitDecision, makeDecision, type DecisionSink } from "./decisions.ts";

export interface CheckResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  reason: string;
  /** Seller's own description of the resource, from its 402 terms. */
  description?: string;
}

const readBody = async (res: Response): Promise<unknown> => {
  const text = await res.text().catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

function describeTerms(raw: Record<string, unknown>): string | undefined {
  const res = raw.resource as { description?: unknown } | undefined;
  if (res && typeof res.description === "string" && res.description) return res.description;
  if (typeof raw.description === "string" && raw.description) return raw.description;
  const first = (raw.accepts as { description?: unknown }[] | undefined)?.[0];
  return typeof first?.description === "string" && first.description ? first.description : undefined;
}

/** Unpaid check: one request, expects HTTP 402 with an acceptable option at the listed price and payTo. */
export async function unpaidCheck(
  seller: Seller,
  req: BuyRequest = {},
  opts: { fetch?: typeof fetch; network?: string; timeoutMs?: number } = {},
): Promise<CheckResult> {
  const t0 = Date.now();
  const f = opts.fetch ?? fetch;
  const network = opts.network ?? process.env.X402_NETWORK ?? "hedera:testnet";
  const prepared = adapterFor(seller).prepare(seller, req);
  if ("error" in prepared) return { ok: false, status: 0, latencyMs: 0, reason: prepared.error };
  let res: Response;
  try {
    res = await f(prepared.url, {
      method: prepared.method,
      headers: prepared.headers,
      body: prepared.body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
  } catch (e) {
    return { ok: false, status: 0, latencyMs: Date.now() - t0, reason: `unreachable: ${(e as Error).message}` };
  }
  const body = await readBody(res);
  const latencyMs = Date.now() - t0;
  if (res.status !== 402) return { ok: false, status: res.status, latencyMs, reason: `expected 402, got ${res.status}` };
  let info;
  try {
    info = parsePaymentRequired((n) => res.headers.get(n), body);
  } catch (e) {
    return { ok: false, status: 402, latencyMs, reason: `unreadable 402: ${(e as Error).message}` };
  }
  if (!info) return { ok: false, status: 402, latencyMs, reason: "402 without x402 terms" };
  const description = describeTerms(info.raw);
  const pick = selectRequirement(info, seller, network);
  if (!pick.ok) return { ok: false, status: 402, latencyMs, reason: pick.reason, ...(description ? { description } : {}) };
  if (pick.requirement.amount !== seller.price) {
    return { ok: false, status: 402, latencyMs, reason: `price ${pick.requirement.amount} differs from listed ${seller.price}`, ...(description ? { description } : {}) };
  }
  return { ok: true, status: 402, latencyMs, reason: "402 with listed price and payTo", ...(description ? { description } : {}) };
}

/** Sorted top-level keys of a JSON delivery; null when nothing usable was delivered. */
export function deliverySchema(body: unknown): string[] | null {
  if (body === null || body === undefined || body === "") return null;
  if (Array.isArray(body)) return body.length ? ["[]"] : null;
  if (typeof body === "object") {
    const keys = Object.keys(body as object).sort();
    return keys.length ? keys : null;
  }
  return typeof body === "string" && body.trim() ? ["text"] : null;
}

export interface ProberOptions {
  catalogue: Pick<Catalogue, "list" | "refresh">;
  book: ProbeBook;
  /** Request to send each seller (query/body for sellers that need input). */
  requestFor?: (seller: Seller) => BuyRequest;
  check?: (seller: Seller, req: BuyRequest) => Promise<CheckResult>;
  /** Paid probe; used only when `paidProbes` is on. */
  buy?: (seller: Seller, req: BuyRequest) => Promise<BuyResult>;
  paidProbes?: boolean;
  /** Only HBAR sellers at or below this price get a paid probe. Default 0.05 HBAR. */
  paidMaxTinybar?: bigint;
  /** Writes ix.probes / ix.success / ix.last-ok for one label in one transaction. */
  writeRecords?: (label: string, records: { "ix.probes": string; "ix.success": string; "ix.last-ok": string }) => Promise<string>;
  /** Minimum time between ENS writes for one seller. Default 6 h. */
  ensWriteEveryMs?: number;
  /** Most ENS writes per run. Default 8. */
  maxEnsWritesPerRun?: number;
  /** Unregisters the subname. Called only when `pruneOnchain` is on. */
  prune?: (label: string) => Promise<string>;
  /** Lists the seller again after a pass. Called only when `pruneOnchain` is on and the name was pruned on chain. */
  readmit?: (entry: CatalogueEntry) => Promise<string | undefined>;
  pruneOnchain?: boolean;
  failLimit?: number;
  onDecision?: DecisionSink;
  concurrency?: number;
  now?: () => Date;
  log?: (msg: string) => void;
}

export interface ProbeRunSummary {
  at: string;
  checked: number;
  passed: number;
  paid: number;
  pruned: string[];
  readmitted: string[];
  ensWrites: { ens: string; tx?: string; error?: string }[];
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(n, queue.length) }, async () => {
      for (let t = queue.shift(); t !== undefined; t = queue.shift()) await fn(t);
    }),
  );
}

const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

export function createProber(o: ProberOptions) {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? ((m: string) => console.log(`probe: ${m}`));
  const failLimit = o.failLimit ?? 3;
  const check = o.check ?? ((s: Seller, req: BuyRequest) => unpaidCheck(s, req));
  const paidMax = o.paidMaxTinybar ?? 5_000_000n;
  const every = o.ensWriteEveryMs ?? 6 * 3_600_000;
  const maxWrites = o.maxEnsWritesPerRun ?? 8;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<ProbeRunSummary> | null = null;

  async function probeOne(entry: CatalogueEntry, summary: ProbeRunSummary) {
    const s = entry.seller;
    const rec = o.book.ensure(s.ens, s.reliability);
    const req = o.requestFor?.(s) ?? {};
    const c = await check(s, req);
    const t = now();
    let pass = c.ok;
    let reason = c.reason;

    const paidDue =
      c.ok &&
      o.paidProbes &&
      o.buy &&
      s.asset === "HBAR" &&
      BigInt(s.price) <= paidMax &&
      (!rec.paid || day(rec.paid.at) !== day(t));
    if (paidDue) {
      const r = await o.buy!(s, req);
      const schema = r.ok ? deliverySchema(r.body) : null;
      const delivered = r.ok && schema !== null;
      const prev = rec.paid?.schema;
      rec.paid = {
        at: t.toISOString(),
        ok: delivered,
        latencyMs: r.latencyMs,
        ...(r.txId ? { txId: r.txId } : {}),
        ...(schema ? { schema } : {}),
        ...(schema && prev && prev.join(",") !== schema.join(",") ? { schemaChanged: true } : {}),
        ...(delivered ? {} : { reason: r.refused ?? r.error ?? `answered ${r.status} with no usable body` }),
      };
      summary.paid++;
      if (!delivered) {
        pass = false;
        reason = `paid probe: ${rec.paid.reason}`;
      }
    }

    rec.probes++;
    rec.lastCheckAt = t.toISOString();
    rec.lastStatus = c.status;
    rec.lastReason = reason;
    rec.latencyMs = c.latencyMs;
    if (c.description) rec.description = c.description;
    summary.checked++;

    if (pass) {
      rec.passes++;
      rec.consecutiveFails = 0;
      rec.lastOk = t.toISOString();
      summary.passed++;
      if (rec.pruned) await readmit(entry, rec, summary);
    } else {
      rec.consecutiveFails++;
      if (!rec.pruned && rec.consecutiveFails >= failLimit) await prune(entry, rec, reason, summary);
    }
  }

  const candidateOf = (e: CatalogueEntry, rec: ProbeRecord) => ({
    ens: e.seller.ens,
    price: e.seller.price,
    asset: e.seller.asset,
    score: 0,
    success: successRate(rec),
    ...(rec.latencyMs !== undefined ? { latencyMs: rec.latencyMs } : {}),
  });

  async function prune(e: CatalogueEntry, rec: ProbeRecord, why: string, summary: ProbeRunSummary) {
    rec.pruned = true;
    rec.prunedAt = now().toISOString();
    let onchain = "on-chain prune off";
    if (o.pruneOnchain && o.prune && e.source.kind === "ens") {
      try {
        rec.prunedTx = await o.prune(e.label);
        onchain = `subname unregistered in ${rec.prunedTx}`;
      } catch (err) {
        onchain = `on-chain prune failed: ${(err as Error).message.slice(0, 120)}`;
      }
    }
    summary.pruned.push(e.seller.ens);
    log(`PRUNE ${e.seller.ens}: ${why}`);
    await emitDecision(
      o.onDecision,
      makeDecision("PRUNE", `probe-${day(now())}`, [candidateOf(e, rec)], e.seller.ens, `${rec.consecutiveFails} consecutive failed checks (last: ${why}); ${onchain}`, now()),
    );
  }

  async function readmit(e: CatalogueEntry, rec: ProbeRecord, summary: ProbeRunSummary) {
    rec.pruned = false;
    let onchain = "";
    if (o.pruneOnchain && rec.prunedTx && o.readmit) {
      try {
        const tx = await o.readmit(e);
        onchain = tx ? `; listed again in ${tx}` : "";
        delete rec.prunedTx;
      } catch (err) {
        onchain = `; listing again failed: ${(err as Error).message.slice(0, 120)}`;
      }
    }
    summary.readmitted.push(e.seller.ens);
    log(`READMIT ${e.seller.ens}`);
    await emitDecision(
      o.onDecision,
      makeDecision("PRUNE", `probe-${day(now())}`, [candidateOf(e, rec)], null, `readmitted ${e.seller.ens} after a passing check${onchain}`, now()),
    );
  }

  async function writeEns(entries: CatalogueEntry[], summary: ProbeRunSummary) {
    if (!o.writeRecords) return;
    const t = now().getTime();
    const due = entries.filter((e) => {
      const rec = o.book.get(e.seller.ens);
      if (!rec || rec.pruned || e.source.kind !== "ens") return false;
      if (rec.ensWrittenAt && t - new Date(rec.ensWrittenAt).getTime() < every) return false;
      const next = recordValues(rec);
      const w = rec.ensWritten;
      return !w || w.probes !== next["ix.probes"] || w.success !== next["ix.success"] || w.lastOk !== next["ix.last-ok"];
    });
    for (const e of due.slice(0, maxWrites)) {
      const rec = o.book.get(e.seller.ens)!;
      const values = recordValues(rec);
      try {
        const tx = await o.writeRecords(e.label, values);
        rec.ensWrittenAt = now().toISOString();
        rec.ensWritten = { probes: values["ix.probes"], success: values["ix.success"], lastOk: values["ix.last-ok"] };
        summary.ensWrites.push({ ens: e.seller.ens, tx });
      } catch (err) {
        summary.ensWrites.push({ ens: e.seller.ens, error: (err as Error).message.slice(0, 160) });
      }
    }
  }

  async function runOnce(): Promise<ProbeRunSummary> {
    const summary: ProbeRunSummary = { at: now().toISOString(), checked: 0, passed: 0, paid: 0, pruned: [], readmitted: [], ensWrites: [] };
    try {
      await o.catalogue.refresh();
    } catch (e) {
      log(`catalogue refresh failed: ${(e as Error).message}`);
    }
    const entries = o.catalogue.list();
    await pool(entries, o.concurrency ?? 6, (e) =>
      probeOne(e, summary).catch((err) => log(`${e.seller.ens}: ${(err as Error).message}`)),
    );
    await writeEns(entries, summary);
    o.book.save();
    log(`checked ${summary.checked}, passed ${summary.passed}, paid ${summary.paid}, ENS writes ${summary.ensWrites.length}`);
    return summary;
  }

  return {
    /** One full pass; concurrent callers share the same run. */
    runOnce(): Promise<ProbeRunSummary> {
      running ??= runOnce().finally(() => (running = null));
      return running;
    },
    start(intervalMs: number, firstDelayMs = 5_000) {
      const tick = () => void this.runOnce().catch((e) => log(`run failed: ${(e as Error).message}`));
      setTimeout(tick, firstDelayMs).unref();
      timer = setInterval(tick, intervalMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}

export function recordValues(rec: ProbeRecord) {
  return {
    "ix.probes": String(rec.probes),
    "ix.success": String(successRate(rec)),
    "ix.last-ok": rec.lastOk ?? "",
  };
}
