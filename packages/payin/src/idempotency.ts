// Idempotency for paid requests, keyed by the x402 payment-identifier extension.
// A settled response is cached; a repeat with the same id and the same payment terms gets
// the cached response and is never settled twice.

export interface CachedResponse {
  status: number;
  headers: [string, string][];
  /** base64 body */
  body: string;
}

export type IdempotencyEntry =
  | { state: "pending"; fingerprint: string; since: number }
  | { state: "done"; fingerprint: string; since: number; response: CachedResponse };

export type ReserveResult = { ok: true } | { ok: false; entry: IdempotencyEntry };

/** Storage for payment identifiers. `reserve` must be atomic (insert only if absent). */
export interface IdempotencyStore {
  reserve(key: string, fingerprint: string): Promise<ReserveResult>;
  complete(key: string, fingerprint: string, response: CachedResponse): Promise<void>;
  /** Drop a pending reservation, e.g. when the buyer was not charged and may retry. */
  release(key: string): Promise<void>;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();

  constructor(
    private readonly opts: { ttlMs?: number; pendingTtlMs?: number; now?: () => number } = {},
  ) {}

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private live(key: string): IdempotencyEntry | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    const ttl = e.state === "pending" ? (this.opts.pendingTtlMs ?? 10 * 60_000) : (this.opts.ttlMs ?? 24 * 3600_000);
    if (this.now() - e.since > ttl) {
      this.entries.delete(key);
      return undefined;
    }
    return e;
  }

  async reserve(key: string, fingerprint: string): Promise<ReserveResult> {
    const existing = this.live(key);
    if (existing) return { ok: false, entry: existing };
    this.entries.set(key, { state: "pending", fingerprint, since: this.now() });
    return { ok: true };
  }

  async complete(key: string, fingerprint: string, response: CachedResponse): Promise<void> {
    this.entries.set(key, { state: "done", fingerprint, since: this.now(), response });
  }

  async release(key: string): Promise<void> {
    if (this.entries.get(key)?.state === "pending") this.entries.delete(key);
  }

  get size() {
    return this.entries.size;
  }
}

export async function toCached(res: Response): Promise<{ cached: CachedResponse; response: Response }> {
  const buf = Buffer.from(await res.arrayBuffer());
  const headers: [string, string][] = [];
  res.headers.forEach((v, k) => headers.push([k, v]));
  return {
    cached: { status: res.status, headers, body: buf.toString("base64") },
    response: new Response(res.status === 204 ? null : buf, { status: res.status, headers: res.headers }),
  };
}

export function fromCached(c: CachedResponse): Response {
  const headers = new Headers(c.headers);
  headers.set("X-Idempotent-Replay", "true");
  return new Response(c.status === 204 ? null : Buffer.from(c.body, "base64"), { status: c.status, headers });
}
