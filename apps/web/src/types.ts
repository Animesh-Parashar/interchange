// Shapes of the API responses the pages read.

export interface CatalogueSeller {
  ens: string;
  name: string;
  endpoint: string;
  method: string;
  price: string;
  asset: string;
  payTo: string;
  category: string;
  categoryReason?: string;
  status: "live" | "probation" | "pruned";
  team?: string;
  reliability: { probes: number; success: number; lastOk: string | null; consecutiveFails: number };
  source: { kind: "ens"; resolver?: string; readAt?: string } | { kind: "seed"; reason?: string; resolver?: undefined };
  probe?: { lastCheckAt?: string; lastStatus?: number; lastReason?: string; latencyMs?: number; description?: string };
}

export interface CatalogueResponse {
  count: number;
  onEns: number;
  refreshedAt: string | null;
  sellers: CatalogueSeller[];
}

export interface TapeEntry {
  ts: string;
  orderId: string;
  kind: "QUOTE" | "FILL" | "FAIL" | "REFUND";
  side: "buy" | "sell";
  ens?: string;
  amount: string;
  asset: string;
  txId?: string;
  label?: "outside" | "arranged" | "own-test";
}

export type Money = Record<string, { amount: string; value: string }>;

export interface LedgerLineView {
  seq: number;
  type: "REV" | "COST" | "REFUND" | "LOSS";
  label: "outside" | "arranged" | "own-test";
  counterparty: string;
  amount: string;
  asset: string;
  orderId: string;
  txId: string;
  ts: string;
  status: string;
  hashscan?: string;
  hcsMessage?: string;
}

export interface LedgerResponse {
  account: string;
  topic: string;
  asOf: string;
  summary: {
    revenueOutside: Money;
    revenueArranged: Money;
    ownTestVolume: Money;
    costs: Money;
    losses: Money;
    refunds: Money;
    fees: Money;
    feeBreakdown?: { trades: Money; hcsMessages: Money; setupAndOther: Money };
    net: Money;
    outsideCounterparties: number;
    upstreamSellersPaid: number;
    lines: number;
    matched: number;
    pending: number;
    mismatches: number;
  };
  counterparties: { outside: string[]; upstreamSellers: string[] };
  lines: LedgerLineView[];
  /** On-chain transactions that are not trades: setup, topics, swaps, transfers in. */
  other?: { kind: string; fee: string; hashscan?: string }[];
}
