// Buy once from one catalogue seller with the router account, and record the purchase.
//   node --env-file=.env --import tsx scripts/buy-once.ts <label>
// Refuses non-HBAR sellers, prices above 0.1 HBAR, and labels already bought (data/purchases.jsonl).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { hashscanTx, type Seller } from "@ix/shared";
import { SpendCaps, buy, capsFromEnv, hederaSigner } from "@ix/payout";

const MAX_TINYBAR = 10_000_000n; // 0.1 HBAR

const label = process.argv[2];
if (!label) {
  console.error("usage: buy-once.ts <label>");
  process.exit(2);
}

const seedPath = new URL("../apps/api/data/sellers.seed.json", import.meta.url);
const logDir = new URL("../data/", import.meta.url);
const logPath = new URL("purchases.jsonl", logDir);

const seed = JSON.parse(readFileSync(seedPath, "utf8")) as (Omit<Seller, "ens"> & { label: string })[];
const entry = seed.find((s) => s.label === label);
if (!entry) {
  console.error(`no seller labelled ${label}`);
  process.exit(2);
}
const { label: _l, ...rest } = entry;
const seller: Seller = { ...rest, ens: `${label}.${process.env.ENS_PARENT_NAME ?? "interchange.eth"}` };

if (seller.asset !== "HBAR") throw new Error(`${label} is priced in ${seller.asset}; this script buys HBAR sellers only`);
if (BigInt(seller.price) > MAX_TINYBAR) throw new Error(`${label} costs ${seller.price} tinybar, above the 0.1 HBAR limit`);

const past = existsSync(logPath)
  ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { label: string; txId?: string })
  : [];
const already = past.find((p) => p.label === label && p.txId);
if (already) throw new Error(`${label} was already bought (${already.txId}); not paying again`);

const r = await buy(seller, {}, {
  signer: hederaSigner(),
  caps: new SpendCaps(capsFromEnv()),
  confirm: true,
  mirrorWait: { timeoutMs: 30_000, intervalMs: 2_000 },
});

const snippet = (typeof r.body === "string" ? r.body : JSON.stringify(r.body) ?? "").slice(0, 300);
const record = {
  ts: new Date().toISOString(),
  label,
  seller: seller.name,
  endpoint: seller.endpoint,
  ok: r.ok,
  status: r.status,
  txId: r.txId,
  amount: r.amount,
  asset: r.asset,
  payTo: r.payTo,
  settlement: r.settlement,
  paymentId: r.paymentId,
  latencyMs: r.latencyMs,
  refused: r.refused,
  error: r.error,
  snippet,
};
if (r.txId || r.ok) {
  mkdirSync(logDir, { recursive: true });
  appendFileSync(logPath, JSON.stringify(record) + "\n");
}
console.log(JSON.stringify({ ...record, hashscan: r.txId ? hashscanTx(r.txId) : undefined }, null, 2));
process.exit(r.ok ? 0 : 1);
