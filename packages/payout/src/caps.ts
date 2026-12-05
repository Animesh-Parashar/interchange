// Spend caps: per call, per seller per day, and a global daily cap, per asset.
// Counters live in a pluggable store; the default keeps them in memory.

export interface SpendStore {
  get(key: string): Promise<bigint>;
  add(key: string, amount: bigint): Promise<bigint>;
}

export class MemorySpendStore implements SpendStore {
  private readonly m = new Map<string, bigint>();
  async get(key: string) {
    return this.m.get(key) ?? 0n;
  }
  async add(key: string, amount: bigint) {
    const v = (this.m.get(key) ?? 0n) + amount;
    this.m.set(key, v);
    return v;
  }
}

export interface AssetCaps {
  perCall: bigint;
  perSellerDay: bigint;
  daily: bigint;
}

/** Caps by catalogue asset ("HBAR" or an HTS token id). Assets without caps are refused. */
export type CapTable = Record<string, AssetCaps>;

const TINYBAR = 100_000_000n;

function envBig(env: Record<string, string | undefined>, key: string, fallback: bigint): bigint {
  const v = env[key]?.trim();
  if (!v) return fallback;
  if (!/^\d+$/.test(v)) throw new Error(`${key} must be an integer in the smallest unit, got ${JSON.stringify(v)}`);
  return BigInt(v);
}

/** HBAR caps from CAP_*_TINYBAR; USDC caps (6 decimals) from CAP_*_USDC_UNITS when set. */
export function capsFromEnv(env: Record<string, string | undefined> = process.env): CapTable {
  const table: CapTable = {
    HBAR: {
      perCall: envBig(env, "CAP_PER_CALL_TINYBAR", 1n * TINYBAR),
      perSellerDay: envBig(env, "CAP_PER_SELLER_DAY_TINYBAR", 5n * TINYBAR),
      daily: envBig(env, "CAP_DAILY_TINYBAR", 20n * TINYBAR),
    },
  };
  const usdc = env.USDC_TOKEN_ID?.trim();
  if (usdc && env.CAP_PER_CALL_USDC_UNITS) {
    table[usdc] = {
      perCall: envBig(env, "CAP_PER_CALL_USDC_UNITS", 0n),
      perSellerDay: envBig(env, "CAP_PER_SELLER_DAY_USDC_UNITS", 1_000_000n),
      daily: envBig(env, "CAP_DAILY_USDC_UNITS", 5_000_000n),
    };
  }
  return table;
}

export type Reservation = { ok: true; release: () => Promise<void> } | { ok: false; reason: string };

const day = (now: Date) => now.toISOString().slice(0, 10);

export class SpendCaps {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    readonly caps: CapTable,
    readonly store: SpendStore = new MemorySpendStore(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  private keys(seller: string, asset: string) {
    const d = day(this.now());
    return { global: `day:${d}:${asset}`, seller: `seller:${d}:${seller}:${asset}` };
  }

  /** What has been spent today, in total and with one seller. */
  async spent(seller: string, asset: string) {
    const k = this.keys(seller, asset);
    return { today: await this.store.get(k.global), seller: await this.store.get(k.seller) };
  }

  /**
   * Check every cap and, if all pass, count the amount as spent. Serialised so two
   * concurrent buys cannot both pass the same remaining headroom.
   */
  reserve(seller: string, asset: string, amount: bigint): Promise<Reservation> {
    const run = async (): Promise<Reservation> => {
      const c = this.caps[asset];
      if (!c) return { ok: false, reason: `no spend cap configured for asset ${asset}` };
      if (amount > c.perCall) return { ok: false, reason: `per-call cap: ${amount} > ${c.perCall} ${asset}` };
      const k = this.keys(seller, asset);
      const s = await this.store.get(k.seller);
      if (s + amount > c.perSellerDay) {
        return { ok: false, reason: `per-seller daily cap: ${s} spent + ${amount} > ${c.perSellerDay} ${asset} for ${seller}` };
      }
      const g = await this.store.get(k.global);
      if (g + amount > c.daily) return { ok: false, reason: `daily cap: ${g} spent + ${amount} > ${c.daily} ${asset}` };
      await this.store.add(k.seller, amount);
      await this.store.add(k.global, amount);
      let released = false;
      return {
        ok: true,
        release: async () => {
          if (released) return;
          released = true;
          await this.store.add(k.seller, -amount);
          await this.store.add(k.global, -amount);
        },
      };
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }
}
