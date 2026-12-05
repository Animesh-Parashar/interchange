// Settlement lookups on the Hedera mirror node.
import { MIRROR } from "@ix/shared";
import { HBAR_X402_ASSET } from "./requirements.ts";

/** 0.0.123@1700000000.5 -> 0.0.123-1700000000-000000005 (nanos zero-padded). */
export function toMirrorTxId(txId: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d{1,9})$/.exec(txId);
  if (!m) throw new Error(`bad transaction id ${txId}`);
  return `${m[1]}-${m[2]}-${m[3]!.padStart(9, "0")}`;
}

export type Settlement =
  | { state: "settled"; consensusTimestamp: string }
  | { state: "pending" }
  | { state: "failed"; result: string }
  | { state: "mismatch"; detail: string };

export interface MirrorClient {
  settlement(txId: string, expect: { payTo: string; asset: string; amount: string }): Promise<Settlement>;
}

export function mirrorClient(baseUrl = process.env.MIRROR_URL ?? MIRROR.testnet, fetchFn: typeof fetch = fetch): MirrorClient {
  const base = baseUrl.replace(/\/$/, "");
  return {
    async settlement(txId, expect) {
      const res = await fetchFn(`${base}/api/v1/transactions/${encodeURIComponent(toMirrorTxId(txId))}`);
      if (res.status === 404) return { state: "pending" };
      if (!res.ok) throw new Error(`mirror node answered ${res.status}`);
      const body = (await res.json()) as { transactions?: any[] };
      const tx = body.transactions?.find((t) => (t.nonce ?? 0) === 0 && !t.scheduled);
      if (!tx) return { state: "pending" };
      if (tx.result !== "SUCCESS") return { state: "failed", result: String(tx.result) };
      const list: any[] =
        expect.asset === HBAR_X402_ASSET ? (tx.transfers ?? []) : (tx.token_transfers ?? []).filter((t: any) => t.token_id === expect.asset);
      const credited = list.some((t) => t.account === expect.payTo && String(t.amount) === expect.amount);
      if (!credited) return { state: "mismatch", detail: `no credit of ${expect.amount} to ${expect.payTo}` };
      return { state: "settled", consensusTimestamp: String(tx.consensus_timestamp) };
    },
  };
}

/** Poll until the transaction is known (settled, failed or mismatched) or the time runs out. */
export async function waitForSettlement(
  mirror: MirrorClient,
  txId: string,
  expect: { payTo: string; asset: string; amount: string },
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<Settlement> {
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  const interval = opts.intervalMs ?? 1_500;
  for (;;) {
    let s: Settlement;
    try {
      s = await mirror.settlement(txId, expect);
    } catch {
      s = { state: "pending" };
    }
    if (s.state !== "pending" || Date.now() + interval > deadline) return s;
    await new Promise((r) => setTimeout(r, interval));
  }
}
