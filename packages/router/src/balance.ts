// Router balances and the HBAR/USD rate, read from the Hedera mirror node and cached briefly.
import { MIRROR } from "@ix/shared";

export interface Balances {
  /** tinybar */
  hbar: bigint;
  /** HTS token id -> balance in base units */
  tokens: Record<string, bigint>;
  at: string;
}

export interface Treasury {
  balances(): Promise<Balances>;
  /** US dollars per HBAR (network exchange rate). Null if unknown. */
  hbarUsd(): Promise<number | null>;
}

function cached<T>(ttlMs: number, load: () => Promise<T>): () => Promise<T> {
  let hit: { at: number; value: Promise<T> } | undefined;
  return () => {
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = load();
    hit = { at: Date.now(), value };
    value.catch(() => (hit = undefined));
    return value;
  };
}

export function mirrorTreasury(
  account: string,
  opts: { baseUrl?: string; fetch?: typeof fetch; ttlMs?: number } = {},
): Treasury {
  const base = (opts.baseUrl ?? process.env.MIRROR_URL ?? MIRROR.testnet).replace(/\/$/, "");
  const f = opts.fetch ?? fetch;
  const ttl = opts.ttlMs ?? 60_000;
  const get = async (path: string) => {
    const res = await f(`${base}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`mirror node answered ${res.status} for ${path}`);
    return (await res.json()) as any;
  };
  return {
    balances: cached(ttl, async () => {
      const j = await get(`/api/v1/accounts/${encodeURIComponent(account)}`);
      const tokens: Record<string, bigint> = {};
      for (const t of j.balance?.tokens ?? []) tokens[String(t.token_id)] = BigInt(t.balance);
      return { hbar: BigInt(j.balance?.balance ?? 0), tokens, at: new Date().toISOString() };
    }),
    hbarUsd: cached(10 * ttl, async () => {
      try {
        const j = await get(`/api/v1/network/exchangerate`);
        const r = j.current_rate;
        const usd = Number(r.cent_equivalent) / Number(r.hbar_equivalent) / 100;
        return usd > 0 && Number.isFinite(usd) ? usd : null;
      } catch {
        return null;
      }
    }),
  };
}

/** Fixed balances, for tests and dry runs. */
export function staticTreasury(b: Partial<Balances> & { hbarUsd?: number | null }): Treasury {
  return {
    balances: async () => ({ hbar: b.hbar ?? 0n, tokens: b.tokens ?? {}, at: b.at ?? new Date(0).toISOString() }),
    hbarUsd: async () => b.hbarUsd ?? null,
  };
}
