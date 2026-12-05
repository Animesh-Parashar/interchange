// Treasury from the command line.
//   pnpm treasury:run --once             one dry run: observe, ask the model, show what would happen; pays nothing
//   pnpm treasury:run --once --execute   one real cycle: buys a price signal, asks Naysayer, swaps if GRANTED
//   pnpm treasury:run [--execute]        keep running every TREASURY_INTERVAL_MIN minutes
//   pnpm treasury:approve <id>           execute a PENDING swap (caps, pool quote and Naysayer run again)
import { createEnsReader, createSellerResolver } from "@ix/ens";
import { recorderFromEnv } from "@ix/ledger";
import { SpendCaps, capsFromEnv, hederaSigner } from "@ix/payout";
import { staticTreasury } from "@ix/router";
import { loadSeed } from "./app.ts";
import { ledgerFromEnv } from "./ledger.ts";
import { createRouterRuntime } from "./pack.ts";
import { approvePending, describeReport, runCycle, treasuryFromEnv } from "./treasury.ts";

const args = process.argv.slice(2);
const command = args[0] === "approve" ? "approve" : "run";
const execute = command === "approve" || args.includes("--execute");

const resolver = process.env.SEPOLIA_RPC_URL ? createSellerResolver(createEnsReader()) : undefined;
const caps = capsFromEnv();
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
  caps,
  tape: [],
  routerAccount: process.env.HEDERA_ACCOUNT_ID,
  probeBookPath: null,
});
await rt.catalogue.refresh().catch((e) => console.warn(`catalogue: ${(e as Error).message}; using the seed list`));

const ledger = execute ? ledgerFromEnv() : null;
const recorder = execute ? (ledger?.recorder ?? recorderFromEnv()) : null;
if (execute && !recorder) throw new Error("--execute needs HEDERA_PRIVATE_KEY, HCS_LEDGER_TOPIC and HCS_DECISION_TOPIC");

const { deps, policy } = await treasuryFromEnv({
  sellers: () => rt.catalogue.sellers(),
  tape: () => [],
  resolve: resolver ? (ens) => resolver.resolveSeller(ens) : undefined,
  buyOptions: execute ? { signer: hederaSigner(), caps: new SpendCaps(caps) } : undefined,
  recorder,
  onUpstream: ledger?.onUpstream,
});

const show = (r: Awaited<ReturnType<typeof runCycle>>) => {
  console.log(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(describeReport(r));
};

const finish = async () => {
  await recorder?.flush();
};

if (command === "approve") {
  const id = args[1];
  if (!id) throw new Error("usage: pnpm treasury:approve <id>");
  show(await approvePending(deps, id));
  await finish();
  process.exit(0);
}

if (args.includes("--once")) {
  show(await runCycle(deps, { execute }));
  await finish();
  process.exit(0);
}

console.log(`treasury: ${execute ? "acting" : "dry run"} every ${policy.intervalMin} min (Ctrl-C to stop)`);
for (;;) {
  try {
    show(await runCycle(deps, { execute }));
    await finish();
  } catch (e) {
    console.warn(`treasury: cycle failed: ${e instanceof Error ? e.message : e}`);
  }
  await new Promise((r) => setTimeout(r, policy.intervalMin * 60_000));
}
