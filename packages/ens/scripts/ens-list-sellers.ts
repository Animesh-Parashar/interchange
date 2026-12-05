// List seed sellers as subnames of the parent name, each with its own PermissionedResolver.
//
//   pnpm --filter @ix/ens list-sellers [label ...]
//
// Without labels, lists every seller in apps/api/data/sellers.seed.json. Already-listed names are skipped.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatEther } from "viem";
import { createEnsWriter, createSellerResolver, createSellerSubname, etherscanTx, type SellerListing } from "../src/index.ts";

type SeedSeller = SellerListing & { label: string };

const seedPath = fileURLToPath(new URL("../../../apps/api/data/sellers.seed.json", import.meta.url));
const seed = JSON.parse(readFileSync(seedPath, "utf8")) as SeedSeller[];

async function main() {
  const w = createEnsWriter();
  const labels = process.argv.slice(2);
  const chosen = labels.length ? labels.map((l) => seed.find((s) => s.label === l) ?? fail(`unknown label ${l}`)) : seed;
  const before = await w.publicClient.getBalance({ address: w.account.address });

  for (const s of chosen) {
    const out = await createSellerSubname(w, s.label, s);
    if (out.existed) {
      console.log(`${out.name}: already listed (resolver ${out.resolver})`);
      continue;
    }
    console.log(`${out.name}: resolver ${out.resolver}`);
    for (const [k, h] of Object.entries(out.txs)) console.log(`  ${k.padEnd(16)} ${etherscanTx(h)}`);
  }

  const resolver = createSellerResolver(w, { ttlMs: 0 });
  for (const s of chosen) {
    const got = await resolver.resolveSeller(`${s.label}.${w.parentName}`);
    console.log(`resolve ${s.label}: ${got ? `${got.endpoint} ${got.price} ${got.asset} -> ${got.payTo}` : "NOT RESOLVING"}`);
  }
  const after = await w.publicClient.getBalance({ address: w.account.address });
  console.log(`gas spent: ${formatEther(before - after)} ETH`);
}

function fail(msg: string): never {
  throw new Error(msg);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
