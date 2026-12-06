import "./env.ts";
import { serve } from "@hono/node-server";
import { createApp, loadSeed } from "./app.ts";
import { createPaywall, type HederaNetwork } from "@ix/payin";
import type { PayerLabel, TapeEntry } from "@ix/shared";
import { SpendCaps, capsFromEnv, hederaSigner } from "@ix/payout";
import { makeBuyUpstream } from "./upstream.ts";
import { createEnsReader, createSellerResolver } from "@ix/ens";
import { ledgerFromEnv, onDecision, useLedger } from "./ledger.ts";
import { routerFromEnv } from "./pack.ts";
import { claimDepsFromEnv, claimRoutes } from "./claim.ts";
import { startTreasury } from "./treasury.ts";
import { webHandler } from "./web.ts";

const tape: TapeEntry[] = [];
const list = (v?: string) => (v ?? "").replace(/\s+#.*$/, "").split(",").map((s) => s.trim()).filter(Boolean);
// Books on HCS; payer labels resolve EVM addresses in OWN_TEST_ACCOUNTS / ARRANGED_ACCOUNTS to account ids.
const ledger = ledgerFromEnv();
useLedger(ledger);
const ownTest = new Set(list(process.env.OWN_TEST_ACCOUNTS));
const arranged = new Set(list(process.env.ARRANGED_ACCOUNTS));
const labelFor = (payer: string): PayerLabel =>
  ledger ? ledger.labeller.labelFor(payer) : ownTest.has(payer) ? "own-test" : arranged.has(payer) ? "arranged" : "outside";

const payTo = process.env.HEDERA_ACCOUNT_ID;
const paywall = payTo
  ? createPaywall({
      payTo,
      network: (process.env.X402_NETWORK ?? "hedera:testnet") as HederaNetwork,
      facilitatorUrl: list(process.env.X402_FACILITATOR_URL).length ? list(process.env.X402_FACILITATOR_URL) : undefined,
      onSettled: (s) => {
        console.log(`settled ${s.amount} ${s.asset} from ${s.payer} for ${s.path}: ${s.hashscan}`);
        tape.push({
          ts: new Date().toISOString(),
          orderId: s.orderId,
          kind: "FILL",
          side: "sell",
          ens: decodeURIComponent(s.path.split("/").pop() ?? ""),
          amount: s.amount,
          asset: s.asset,
          txId: s.txId,
          label: labelFor(s.payer),
        });
        ledger?.onSettled(s);
      },
      onSettleFailed: (f) => {
        console.warn(`settlement failed for ${f.path}: ${f.reason}`);
        ledger?.onSettleFailed(f);
      },
    })
  : undefined;
if (!paywall) console.warn("HEDERA_ACCOUNT_ID not set: paid routes are disabled");

const caps = capsFromEnv();
const spend = new SpendCaps(caps);
const signer = paywall ? hederaSigner() : undefined;
const buyUpstream = signer ? makeBuyUpstream({ tape, signer, caps: spend, onPurchase: ledger?.onUpstream }) : undefined;

// Sellers are read from ENS on every paid request (short cache), so editing a record redirects the next payment.
const ens = process.env.SEPOLIA_RPC_URL ? createSellerResolver(createEnsReader()) : undefined;
if (!ens) console.warn("SEPOLIA_RPC_URL not set: resolving sellers from the seed list");

// Router: catalogue, probe loop, categories and the composed pre-trade pack.
const router = routerFromEnv({
  seed: loadSeed,
  tape,
  resolver: ens,
  buyOptions: signer ? { signer, caps: spend } : undefined,
  caps,
  onDecision: (d) => {
    console.log(`decision ${d.type} ${d.orderId}: ${d.reason}`);
    onDecision(d);
  },
  onUpstream: ledger?.onUpstream,
});

const app = createApp({
  resolveSeller: ens?.resolveSeller,
  sellers: () => router.rt.catalogue.sellers(),
  catalogue: router.catalogue,
  pack: router.pack,
  tape: () => tape,
  paywall,
  buyUpstream,
  publicBaseUrl: process.env.PUBLIC_BASE_URL,
  ledger: ledger?.books,
  claim: claimRoutes(claimDepsFromEnv({ onClaimed: (name) => ens?.invalidate(name) })),
  web: webHandler(),
});
const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => console.log(`interchange api on :${port}`));
router.start();
// Treasury: an LLM-decided HBAR -> USDC swap cycle, off unless TREASURY_ENABLED=on.
startTreasury({
  sellers: () => router.rt.catalogue.sellers(),
  tape: () => tape,
  resolve: ens?.resolveSeller,
  buyOptions: signer ? { signer, caps: spend } : undefined,
  recorder: ledger?.recorder,
  onUpstream: ledger?.onUpstream,
});
paywall?.init().catch((e) => console.warn(`facilitator not reachable yet: ${e instanceof Error ? e.message : e}`));
