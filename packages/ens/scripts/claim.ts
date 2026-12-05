// Claim a seller subname with the Hedera ECDSA key of the account it pays.
//
//   SELLER_KEY_FILE=/path/outside/repo/seller.env \
//     pnpm --filter @ix/ens claim --ens my-seller.interchange.eth [--account 0.0.1234] [--api https://...] [--days 365]
//
// The key file holds SELLER_PRIVATE_KEY=<hex or DER> and optionally SELLER_HEDERA_ACCOUNT=0.0.x.
// The consent is built and checked locally, signed locally, and only the signature is sent.
// No Sepolia ETH is needed: the router pays for the claim transactions.
import { isDeepStrictEqual, parseArgs } from "node:util";
import { consentKey, consentTypedDataJson, DEFAULT_CONSENT_SECONDS } from "../src/index.ts";
import { loadSellerKey } from "./seller-key.ts";

const { values: args } = parseArgs({
  options: {
    ens: { type: "string" },
    account: { type: "string" },
    api: { type: "string" },
    days: { type: "string" },
    "key-file": { type: "string" },
  },
});

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function main() {
  const ens = args.ens?.toLowerCase();
  if (!ens) throw new Error("--ens <label>.<parent>.eth is required");
  const api = (args.api ?? process.env.INTERCHANGE_API_URL ?? "https://interchange-api-4vid.onrender.com").replace(/\/$/, "");
  const key = loadSellerKey(args["key-file"]);
  const signer = consentKey(key.privateKey);
  const days = Number(args.days ?? DEFAULT_CONSENT_SECONDS / 86_400);
  if (!Number.isFinite(days) || days <= 0 || days > 730) throw new Error("--days must be between 1 and 730");
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + Math.floor(days * 86_400));
  console.log(`key alias ${signer.address}`);

  // 1. Which account does the subname pay, and is this key that account's alias?
  const listing = await getJson(`${api}/claim/${ens}/typed-data`);
  const hederaAccount = args.account ?? key.hederaAccount ?? (listing.body.hederaAccount as string | undefined);
  if (!hederaAccount) throw new Error(`could not read ${ens}: ${JSON.stringify(listing.body)}`);
  if (listing.status === 200 && String(listing.body.account).toLowerCase() !== signer.address.toLowerCase()) {
    console.warn(`warning: ${ens} pays ${listing.body.hederaAccount}, whose EVM alias is ${listing.body.account}, not this key`);
  }

  // 2. Fetch the typed data for this key and check it is exactly the consent we expect.
  const td = await getJson(`${api}/claim/${ens}/typed-data?account=${signer.address}&expiresAt=${expiresAt}`);
  if (td.status !== 200) throw new Error(`typed-data: ${td.status} ${JSON.stringify(td.body)}`);
  const expected = consentTypedDataJson({ ensName: ens, account: signer.address, expiresAt });
  if (!isDeepStrictEqual(td.body.typedData, expected)) {
    throw new Error("the server's typed data differs from the ENSIP-28 consent built locally; not signing");
  }
  console.log(`consent: node ${expected.message.node}, accountChainId 296, domain chainId ${expected.domain.chainId}, expires ${new Date(Number(expiresAt) * 1000).toISOString()}`);

  // 3. Sign and submit.
  const signature = await signer.sign({ ensName: ens, account: signer.address, expiresAt });
  const res = await getJson(`${api}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ens, hederaAccount, evmAddress: signer.address, signature, expiresAt: Number(expiresAt) }),
  });
  console.log(JSON.stringify(res.body, null, 2));
  if (res.status !== 200) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
