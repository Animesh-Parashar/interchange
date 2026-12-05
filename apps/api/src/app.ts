import { Hono } from "hono";
import { cors } from "hono/cors";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { Seller, type TapeEntry } from "@ix/shared";

const seedUrl = new URL("../data/sellers.seed.json", import.meta.url);

const SeedEntry = Seller.omit({ ens: true }).extend({ label: z.string().regex(/^[a-z0-9-]+$/) });

/** Seed sellers, named `<label>.<ENS_PARENT_NAME>`. ENS (S5) becomes the source of truth once subnames exist. */
export function loadSeed(parent = process.env.ENS_PARENT_NAME ?? "interchange.eth"): Seller[] {
  const raw = z.array(SeedEntry).parse(JSON.parse(readFileSync(seedUrl, "utf8")));
  return raw.map(({ label, ...s }) => ({ ...s, ens: `${label}.${parent}` }));
}

export function createApp(deps: { sellers: () => Seller[]; tape: () => TapeEntry[] }) {
  const app = new Hono();
  app.use("*", cors());

  app.get("/", (c) =>
    c.json({
      name: "Interchange",
      about: "x402 broker agent on Hedera; sellers are ENSv2 subnames",
      routes: ["/catalogue", "/buy/:ensName", "/pack/pretrade", "/ledger", "/tape", "/claim", "/.well-known/x402"],
    }),
  );
  app.get("/health", (c) => c.json({ ok: true, ts: new Date().toISOString() }));

  app.get("/catalogue", (c) => {
    const sellers = deps.sellers().filter((s) => s.status !== "pruned");
    return c.json({ count: sellers.length, sellers });
  });

  app.get("/tape", (c) => c.json({ entries: deps.tape() }));

  // Stubs: owned by S1/S2/S3/S4/S5. Settlement order: verify buyer -> buy upstream -> settle buyer.
  const todo = (stream: string) => (c: any) => c.json({ error: "not implemented", stream }, 501);
  app.get("/buy/:ensName", todo("S1+S2+S5"));
  app.post("/pack/pretrade", todo("S3"));
  app.get("/ledger", todo("S4"));
  app.post("/claim", todo("S5"));
  app.get("/.well-known/x402", todo("S1"));

  return app;
}
