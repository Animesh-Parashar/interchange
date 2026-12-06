import { Hono, type Context, type Handler } from "hono";
import { cors } from "hono/cors";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { Seller, type TapeEntry } from "@ix/shared";
import {
  HEADER_CHARGED,
  HEADER_PAYER,
  HEADER_TX,
  QuoteError,
  discovery,
  type Paywall,
  type PriceQuote,
} from "@ix/payin";

const seedUrl = new URL("../data/sellers.seed.json", import.meta.url);

const SeedEntry = Seller.omit({ ens: true }).extend({ label: z.string().regex(/^[a-z0-9-]+$/) });

/** Seed sellers, named `<label>.<ENS_PARENT_NAME>`. ENS becomes the source of truth once subnames exist. */
export function loadSeed(parent = process.env.ENS_PARENT_NAME ?? "interchange.eth"): Seller[] {
  const raw = z.array(SeedEntry).parse(JSON.parse(readFileSync(seedUrl, "utf8")));
  return raw.map(({ label, ...s }) => ({ ...s, ens: `${label}.${parent}` }));
}

export interface AppDeps {
  sellers: () => Seller[];
  tape: () => TapeEntry[];
  /** x402 paywall for paid routes; without it paid routes answer 503. */
  paywall?: Paywall;
  /** Price a buyer pays for one seller's output. Throw QuoteError to refuse. */
  quote?: (seller: Seller) => PriceQuote | PriceQuote[];
  /** Buys the seller's output upstream. Throw to leave the buyer uncharged. */
  buyUpstream?: (seller: Seller, c: Context) => Promise<unknown>;
  /** Resolves a seller from its ENS name at request time. When set, it is the only source for paid routes. */
  resolveSeller?: (ensName: string) => Promise<Seller | null>;
  /** Catalogue view for GET /catalogue; defaults to the non-pruned `sellers()`. */
  catalogue?: () => unknown;
  /** Paid POST /pack/pretrade handler, built on the paywall. */
  pack?: (paywall: Paywall) => Handler;
  /** Base URL used in discovery; defaults to the request origin. */
  publicBaseUrl?: string;
  /** Books rebuilt from the mirror node, served at GET /ledger. */
  ledger?: () => Promise<unknown>;
  /** Seller claim routes (POST /claim, GET /claim/:ens/typed-data), mounted at /claim. */
  claim?: Hono;
  /** Static web front end; answers undefined for paths it does not serve. */
  web?: (c: Context) => Promise<Response | undefined>;
}

/** Seller price plus a margin (basis points), rounded up, in the seller's own asset. */
export function marginQuote(seller: Seller, marginBps = Number(process.env.MARGIN_BPS_MIN ?? 500)): PriceQuote {
  const amount = (BigInt(seller.price) * BigInt(10_000 + marginBps) + 9_999n) / 10_000n;
  return { amount: amount.toString(), asset: seller.asset };
}

const stubUpstream = async (seller: Seller) => ({ ensName: seller.ens, note: "upstream purchase not wired yet" });

export function createApp(deps: AppDeps) {
  const app = new Hono();
  app.use(
    "*",
    cors({ exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", HEADER_TX, HEADER_PAYER, HEADER_CHARGED] }),
  );

  const index = (c: Context) =>
    c.json({
      name: "Interchange",
      about: "x402 broker agent on Hedera; sellers are ENSv2 subnames",
      routes: ["/catalogue", "/resolve/:ensName", "/buy/:ensName", "/pack/pretrade", "/ledger", "/tape", "/claim", "/claim/:ens/typed-data", "/.well-known/x402"],
      pages: deps.web ? ["/", "/pay", "/integrate", "/sellers"] : [],
    });
  app.get("/api", index);
  // Browsers get the board; API clients asking for JSON get the index.
  app.get("/", async (c) => {
    const accept = c.req.header("accept") ?? "";
    if (!deps.web || (accept.includes("application/json") && !accept.includes("text/html"))) return index(c);
    return (await deps.web(c)) ?? index(c);
  });
  app.get("/health", (c) => c.json({ ok: true, ts: new Date().toISOString() }));

  app.get("/catalogue", (c) => {
    if (deps.catalogue) return c.json(deps.catalogue() as object);
    const sellers = deps.sellers().filter((s) => s.status !== "pruned");
    return c.json({ count: sellers.length, sellers });
  });

  app.get("/tape", (c) => c.json({ entries: deps.tape() }));

  const findSeller = async (ens: string): Promise<Seller> => {
    const name = ens.toLowerCase();
    const seller = deps.resolveSeller
      ? await deps.resolveSeller(name)
      : deps.sellers().find((s) => s.ens === name);
    if (!seller || seller.status === "pruned") {
      throw new QuoteError(deps.resolveSeller ? `${ens} is not a registered seller on ENS` : `unknown seller ${ens}`, 404);
    }
    return seller;
  };

  // Free lookup: the seller as the router reads it from ENS right now, and what /buy would charge.
  app.get("/resolve/:ensName", async (c) => {
    try {
      const seller = await findSeller(c.req.param("ensName") ?? "");
      const q = (deps.quote ?? ((s: Seller) => marginQuote(s)))(seller);
      return c.json({ source: deps.resolveSeller ? "ens" : "seed", seller, buyQuote: Array.isArray(q) ? q : [q] });
    } catch (e) {
      if (e instanceof QuoteError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });

  // Paid: verify the buyer's payment, buy upstream, settle the buyer only if the purchase succeeded.
  const paywall = deps.paywall;
  if (paywall) {
    const quote = deps.quote ?? ((s: Seller) => marginQuote(s));
    const buyUpstream = deps.buyUpstream ?? stubUpstream;
    app.get(
      "/buy/:ensName",
      paywall.paid({
        route: "GET /buy/:ensName",
        description: "Buy one seller's output through Interchange",
        price: async (c) => quote(await findSeller(c.req.param("ensName") ?? "")),
        handler: async (c) => c.json(await buyUpstream(await findSeller(c.req.param("ensName") ?? ""), c)),
      }),
    );
    if (deps.pack) app.post("/pack/pretrade", deps.pack(paywall));
  } else {
    app.get("/buy/:ensName", (c) => c.json({ error: "payments not configured" }, 503));
  }

  app.get("/.well-known/x402", (c) => {
    if (!paywall) return c.json({ version: 1, resources: [] });
    return c.json(discovery(paywall, deps.publicBaseUrl ?? new URL(c.req.url).origin));
  });

  const todo = (c: Context) => c.json({ error: "not implemented" }, 501);
  app.post("/pack/pretrade", todo);
  app.get("/ledger", async (c) => {
    if (!deps.ledger) return c.json({ error: "ledger not configured" }, 503);
    try {
      return c.json(await deps.ledger());
    } catch (e) {
      console.error("ledger: rebuild failed", e);
      return c.json({ error: "mirror node unavailable, try again shortly" }, 502);
    }
  });
  if (deps.claim) app.route("/claim", deps.claim);
  else app.post("/claim", todo);

  if (deps.web) {
    const web = deps.web;
    app.get("*", async (c, next) => (await web(c)) ?? next());
  }

  return app;
}
