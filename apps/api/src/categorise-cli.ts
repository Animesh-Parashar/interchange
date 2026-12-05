// Rebuild apps/api/data/categories.json: read every listing from ENS, run one unpaid check per seller
// to read its own description, and let the LLM categorise any seller whose text changed.
//   node --env-file=.env --import tsx apps/api/src/categorise-cli.ts
// Writes nothing to ENS and pays no one.
import { createEnsReader, createSellerResolver } from "@ix/ens";
import { capsFromEnv } from "@ix/payout";
import { staticTreasury } from "@ix/router";
import { loadSeed } from "./app.ts";
import { CATEGORIES_PATH, catalogueView, createRouterRuntime } from "./pack.ts";

if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not set");
const resolver = process.env.SEPOLIA_RPC_URL ? createSellerResolver(createEnsReader(), { ttlMs: 0 }) : undefined;
const rt = createRouterRuntime({
  seed: loadSeed,
  ...(resolver
    ? {
        resolve: async (name: string) => {
          const r = await resolver.resolveDetailed(name);
          return r && { seller: r.seller, resolver: r.resolver, agentContext: r.records.text["agent-context"] };
        },
      }
    : {}),
  treasury: staticTreasury({}),
  caps: capsFromEnv(),
  tape: [],
  routerAccount: process.env.HEDERA_ACCOUNT_ID,
  probeBookPath: null,
  env: { ...process.env, PAID_PROBES: "off", PRUNE_ONCHAIN: "off" },
});

await rt.prober.runOnce();
const r = await rt.refreshCategories();
const view = catalogueView(rt);
console.log(`${r.changed.length} categorised, ${r.failed.length} failed; ${view.onEns}/${view.count} listings read from ENS; cache ${CATEGORIES_PATH}`);
for (const s of view.sellers) {
  console.log(`${s.label.padEnd(18)} ${s.category.padEnd(12)} (listed ${s.listedCategory}) ${s.source.kind.padEnd(4)} ${s.probe?.lastReason ?? ""}`);
}
