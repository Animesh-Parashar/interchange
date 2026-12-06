// Books wiring for the API: every buyer settlement, upstream purchase and routing decision is
// written to HCS in the background, and GET /ledger rebuilds the books from the mirror node.
import type { Seller } from "@ix/shared";
import type { Settlement, SettlementFailure } from "@ix/payin";
import type { BuyResult } from "@ix/payout";
import {
  labellerFromEnv,
  ledgerMirror,
  ledgerView,
  reconcile,
  recorderFromEnv,
  type DecisionInput,
  type LedgerMirror,
  type LedgerView,
  type Labeller,
  type Recorder,
} from "@ix/ledger";

const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;

export interface LedgerWiring {
  /** Paywall hook: the buyer was charged. Own-test payers are recorded but never counted as revenue. */
  onSettled(s: Settlement): void;
  /** Paywall hook: the buyer was not charged after we bought upstream; those costs become losses. */
  onSettleFailed(f: SettlementFailure): void;
  /** Upstream hook: one paid (or attempted) purchase from a seller for an order. */
  onUpstream(orderId: string, seller: Seller, r: BuyResult): void;
  /** Router hook: why a route, price, prune, refusal or swap was chosen. */
  onDecision(d: DecisionInput): void;
  /** Books rebuilt from the mirror node (cached briefly). */
  books(): Promise<LedgerView>;
  labeller: Labeller;
  recorder: Recorder | null;
}

export interface LedgerWiringOptions {
  account: string;
  ledgerTopic: string;
  recorder: Recorder | null;
  labeller: Labeller;
  mirror: LedgerMirror;
  network?: "testnet" | "mainnet";
  cacheMs?: number;
  log?: (m: string) => void;
}

export function createLedgerWiring(o: LedgerWiringOptions): LedgerWiring {
  const log = o.log ?? ((m: string) => console.warn(m));
  const rec = o.recorder;
  // Upstream costs per order, so a failed buyer settlement can turn them into losses.
  const costs = new Map<string, { seller: string; txId: string; amount: string; asset: string }[]>();
  const remember = (orderId: string, c: { seller: string; txId: string; amount: string; asset: string }) => {
    const list = costs.get(orderId) ?? [];
    list.push(c);
    costs.set(orderId, list);
    if (costs.size > 1000) costs.delete(costs.keys().next().value!);
  };

  const accountOf = async (payer: string): Promise<string | null> => {
    if (ACCOUNT_ID.test(payer)) return payer;
    if (/^0x[0-9a-fA-F]{40}$/.test(payer)) return o.mirror.accountByEvm(payer).catch(() => null);
    return null;
  };

  let cache: { at: number; view: Promise<LedgerView> } | null = null;

  return {
    labeller: o.labeller,
    recorder: rec,
    onSettled(s) {
      costs.delete(s.orderId);
      if (!rec) return;
      void (async () => {
        await o.labeller.ready();
        const counterparty = await accountOf(s.payer);
        if (!counterparty) return log(`ledger: payer ${s.payer} of ${s.txId} is not a Hedera account; REV not recorded`);
        const label = o.labeller.labelFor(s.payer) === "outside" ? o.labeller.labelFor(counterparty) : o.labeller.labelFor(s.payer);
        await rec.recordRevenue({ txId: s.txId, counterparty, amount: s.amount, asset: s.asset, orderId: s.orderId }, label);
      })().catch((e) => log(`ledger: REV for ${s.txId} failed: ${e instanceof Error ? e.message : e}`));
    },
    onSettleFailed(f) {
      const lost = costs.get(f.orderId) ?? [];
      costs.delete(f.orderId);
      for (const c of lost) void rec?.recordLoss({ txId: c.txId, counterparty: c.seller, amount: c.amount, asset: c.asset, orderId: f.orderId });
    },
    onUpstream(orderId, seller, r) {
      if (!r.txId || BigInt(r.amount || "0") <= 0n) return;
      const move = { txId: r.txId, counterparty: r.payTo || seller.payTo, amount: r.amount, asset: r.asset, orderId };
      if (r.ok) {
        remember(orderId, { seller: move.counterparty, txId: r.txId, amount: r.amount, asset: r.asset });
        void rec?.recordCost(move);
      } else if (r.settlement === "settled") {
        // Paid, nothing delivered, and the buyer will not be charged.
        void rec?.recordLoss(move);
      }
    },
    onDecision(d) {
      void rec?.recordDecision(d);
    },
    books() {
      const ttl = o.cacheMs ?? 15_000;
      if (!cache || Date.now() - cache.at > ttl) {
        const view = (async () => {
          const [transactions, messages] = await Promise.all([
            o.mirror.accountTransactions(o.account),
            o.mirror.topicMessages(o.ledgerTopic),
          ]);
          await o.labeller.ready();
          return ledgerView(
            reconcile({
              account: o.account,
              topic: o.ledgerTopic,
              transactions,
              messages,
              network: o.network,
              relabel: (payer) => o.labeller.labelFor(payer),
            }),
          );
        })();
        cache = { at: Date.now(), view };
        view.catch(() => (cache = null));
      }
      return cache.view;
    },
  };
}

export function ledgerFromEnv(env = process.env): LedgerWiring | null {
  const account = env.HEDERA_ACCOUNT_ID;
  const ledgerTopic = env.HCS_LEDGER_TOPIC;
  if (!account || !ledgerTopic) return null;
  const mirror = ledgerMirror(env.MIRROR_URL);
  const labeller = labellerFromEnv(mirror.accountByEvm, env);
  void labeller.ready();
  let recorder: Recorder | null = null;
  try {
    recorder = recorderFromEnv(env);
  } catch (e) {
    console.warn(`ledger: HCS writer disabled: ${e instanceof Error ? e.message : e}`);
  }
  if (!recorder) console.warn("ledger: HCS writer disabled (set HEDERA_PRIVATE_KEY, HCS_LEDGER_TOPIC, HCS_DECISION_TOPIC)");
  return createLedgerWiring({
    account,
    ledgerTopic,
    recorder,
    labeller,
    mirror,
    network: env.HEDERA_NETWORK === "mainnet" ? "mainnet" : "testnet",
  });
}

let active: LedgerWiring | null = null;

/** Makes `w` the ledger that `onDecision` writes to. */
export function useLedger(w: LedgerWiring | null): void {
  active = w;
}

/** Records a routing decision on the decision topic; a no-op when no ledger is configured. */
export function onDecision(d: DecisionInput): void {
  active?.onDecision(d);
}
