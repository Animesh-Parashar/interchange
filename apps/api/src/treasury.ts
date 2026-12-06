// Treasury wiring: the router's balances, Chainlink and SaucerSwap reads, Groq for the decision,
// x402 purchases with the router's caps, the HCS decision topic, and the hourly schedule.
import { fileURLToPath } from "node:url";
import type { Seller, TapeEntry } from "@ix/shared";
import { MIRROR } from "@ix/shared";
import { buy, type BuyOptions, type BuyResult } from "@ix/payout";
import { hederaClient, type Recorder } from "@ix/ledger";
import { mirrorTreasury } from "@ix/router";
import {
  TESTNET,
  approvePending,
  fileStore,
  groqDecider,
  mirrorChain,
  naysayerAdapter,
  policyFromEnv,
  runCycle,
  sdkSwapExecutor,
  type CycleDeps,
  type CycleReport,
  type Policy,
} from "@ix/treasury";

export const TREASURY_STATE_PATH = fileURLToPath(new URL("../../../.data/treasury.json", import.meta.url));

export interface TreasuryWiringOptions {
  sellers: () => Seller[];
  tape: () => TapeEntry[];
  resolve?: (ens: string) => Promise<Seller | null>;
  buyOptions?: BuyOptions;
  recorder?: Recorder | null;
  onUpstream?: (orderId: string, seller: Seller, r: BuyResult) => void;
  env?: Record<string, string | undefined>;
  log?: (m: string) => void;
}

/** EVM address of a Hedera account (its ECDSA alias, or the long-zero form). */
async function evmOf(account: string, base: string): Promise<`0x${string}`> {
  const res = await fetch(`${base}/api/v1/accounts/${account}`, { signal: AbortSignal.timeout(10_000) });
  const j = res.ok ? ((await res.json()) as { evm_address?: string }) : {};
  if (j.evm_address && /^0x[0-9a-fA-F]{40}$/.test(j.evm_address)) return j.evm_address.toLowerCase() as `0x${string}`;
  return `0x${BigInt(account.split(".")[2]!).toString(16).padStart(40, "0")}`;
}

export async function treasuryFromEnv(o: TreasuryWiringOptions): Promise<{ deps: CycleDeps; policy: Policy }> {
  const env = o.env ?? process.env;
  const account = env.HEDERA_ACCOUNT_ID;
  if (!account) throw new Error("HEDERA_ACCOUNT_ID is not set");
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not set");
  const mirror = (env.MIRROR_URL ?? MIRROR.testnet).replace(/\/$/, "");
  const policy = policyFromEnv(env);
  const router = mirrorTreasury(account, { ttlMs: 5_000 });
  const buyOptions = o.buyOptions;
  const recorder = o.recorder ?? null;
  let executor: CycleDeps["executor"];
  const deps: CycleDeps = {
    policy,
    account,
    evmAddress: await evmOf(account, mirror),
    usdc: env.USDC_TOKEN_ID?.replace(/\s+#.*$/, "").trim() || TESTNET.usdc,
    balances: () => router.balances(),
    networkRate: () => router.hbarUsd(),
    chain: mirrorChain(),
    decide: groqDecider({ apiKey: env.GROQ_API_KEY, baseUrl: env.GROQ_BASE_URL, model: env.GROQ_MODEL }),
    sellers: o.sellers,
    resolve: o.resolve,
    tape: o.tape,
    packPrefer: (env.PACK_PREFER ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    naysayerEns: env.TREASURY_NAYSAYER ?? `naysayer.${env.ENS_PARENT_NAME ?? "interchange.eth"}`,
    // Wait long enough for every payment to settle or fail, so each one ends up as a COST (or LOSS) line.
    ...(buyOptions
      ? {
          buy: (s: Seller, req: Parameters<typeof buy>[1]) =>
            buy(s, req, { ...buyOptions, confirm: true, mirrorWait: { timeoutMs: 45_000, intervalMs: 2_000 }, adapters: { ...buyOptions.adapters, naysayer: naysayerAdapter } }),
        }
      : {}),
    onPurchase: o.onUpstream,
    ...(recorder
      ? {
          record: async (d: Parameters<Recorder["recordDecision"]>[0]) => {
            const w = await recorder.recordDecision(d);
            return w.ok ? { ok: true, sequenceNumber: w.sequenceNumber } : { ok: false, error: w.error };
          },
        }
      : {}),
    get executor() {
      return (executor ??= sdkSwapExecutor(hederaClient()));
    },
    store: fileStore(env.TREASURY_STATE_PATH ?? TREASURY_STATE_PATH),
    log: o.log ?? ((m) => console.log(`treasury: ${m}`)),
  };
  return { deps, policy };
}

export function describeReport(r: CycleReport): string {
  const seqs = r.decisions.map((d) => `${d.chosen}${d.seq !== undefined ? ` #${d.seq}` : ""}`).join(", ");
  return `${r.id} [${r.mode}] ${r.summary}${seqs ? ` | decisions: ${seqs}` : ""}`;
}

/** Hourly cycles (TREASURY_INTERVAL_MIN) when TREASURY_ENABLED is on. They pay for inputs and propose; swaps wait for approval. */
export function startTreasury(o: TreasuryWiringOptions): void {
  const env = o.env ?? process.env;
  const policy = policyFromEnv(env);
  if (!policy.enabled) {
    console.log("treasury: off (set TREASURY_ENABLED=on to run it every TREASURY_INTERVAL_MIN minutes)");
    return;
  }
  if (!o.buyOptions || !o.recorder) {
    console.warn("treasury: not started: it needs the router's signer and the HCS recorder");
    return;
  }
  const ready = treasuryFromEnv(o);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { deps } = await ready;
      console.log(`treasury: ${describeReport(await runCycle(deps, { execute: true }))}`);
    } catch (e) {
      console.warn(`treasury: cycle failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void tick(), 60_000).unref();
  setInterval(() => void tick(), policy.intervalMin * 60_000).unref();
  console.log(`treasury: every ${policy.intervalMin} min, at most ${policy.maxSwapHbar} HBAR per swap and ${policy.dailyHbar} per day; every swap waits for pnpm treasury:approve`);
}

export { approvePending, runCycle };
