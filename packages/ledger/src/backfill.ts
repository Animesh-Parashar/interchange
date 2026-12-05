// Ledger lines for trades that happened before the HCS writer was running, rebuilt from the
// mirror node. Only payments are turned into lines; setup transactions stay "other".
import { txIdToMirror, type LedgerLine } from "@ix/shared";
import type { Labeller } from "./labels.ts";
import { costLine, revenueLine } from "./lines.ts";
import type { MirrorTx } from "./mirror.ts";
import { classifyUnrecorded, onChain, type OnChainTx } from "./reconcile.ts";

export interface BackfillPlan {
  lines: LedgerLine[];
  skipped: { txId: string; reason: string }[];
}

const validStart = (mirrorId: string) => {
  const [, s, n] = mirrorId.split("-");
  return Number(s) + Number(`0.${n}`);
};

/**
 * Lines for every payment on the account that has no line on the topic yet.
 * An upstream payment signed while a buyer's payment was in flight (valid start between the
 * buyer's valid start and its consensus time) belongs to the same order.
 */
export function planBackfill(opts: { account: string; transactions: MirrorTx[]; recordedTxIds: Iterable<string>; labeller: Labeller }): BackfillPlan {
  const recorded = new Set([...opts.recordedTxIds].map((t) => txIdToMirror(t)));
  const txs = [...onChain(opts.account, opts.transactions).values()].sort((a, b) => Number(a.consensusTimestamp) - Number(b.consensusTimestamp));
  const skipped: BackfillPlan["skipped"] = [];
  const trades: { tx: OnChainTx; asset: string; amount: bigint; counterparty: string }[] = [];

  for (const tx of txs) {
    if (recorded.has(tx.txId)) continue;
    if (classifyUnrecorded(opts.account, tx) !== null) continue; // not a trade
    const assets = Object.entries(tx.ours);
    if (assets.length !== 1) {
      skipped.push({ txId: tx.txId, reason: `moves ${assets.length} assets` });
      continue;
    }
    const [asset, amount] = assets[0]!;
    const cps = Object.entries(tx.others).filter(([, r]) => r[asset] === -amount).map(([a]) => a);
    if (cps.length !== 1) {
      skipped.push({ txId: tx.txId, reason: "no single counterparty for the amount" });
      continue;
    }
    trades.push({ tx, asset, amount, counterparty: cps[0]! });
  }

  const orderOf = new Map<string, string>();
  for (const t of trades) if (t.amount > 0n) orderOf.set(t.tx.txId, `bf-${t.tx.txId}`);
  for (const t of trades) {
    if (t.amount > 0n) continue;
    const start = validStart(t.tx.txId);
    const buyer = trades.find((r) => r.amount > 0n && validStart(r.tx.txId) <= start && start <= Number(r.tx.consensusTimestamp));
    orderOf.set(t.tx.txId, buyer ? orderOf.get(buyer.tx.txId)! : `bf-${t.tx.txId}`);
  }

  const lines = trades.map(({ tx, asset, amount, counterparty }) => {
    const [acct, s, n] = tx.txId.split("-");
    const move = {
      txId: `${acct}@${s}.${n}`,
      counterparty,
      amount: amount < 0n ? -amount : amount,
      asset,
      orderId: orderOf.get(tx.txId)!,
      ts: new Date(Number(tx.consensusTimestamp) * 1000),
    };
    return amount > 0n ? revenueLine(move, opts.labeller.labelFor(counterparty)) : costLine(move);
  });
  return { lines, skipped };
}
