// Give the router an HCS-14 identity and list it in the HOL Registry Broker.
//   pnpm ledger:identity                 # issue did:hedera + UAID once (kept in data/identity.json)
//   pnpm ledger:identity --register      # also register in the directory (protocol x402)
// Registration never buys credits; if the broker asks for credits the script stops and says how many.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hederaClient } from "../src/client.ts";
import { createAgentIdentity, registerInDirectory, type AgentIdentity } from "../src/identity.ts";

const file = new URL("../../../data/identity.json", import.meta.url);
const network = process.env.HEDERA_NETWORK === "mainnet" ? "mainnet" : "testnet";
const accountId = process.env.HEDERA_ACCOUNT_ID;
const privateKey = process.env.HEDERA_PRIVATE_KEY;
const endpoint = process.env.AGENT_ENDPOINT ?? "https://interchange-api-4vid.onrender.com";
if (!accountId || !privateKey) throw new Error("set HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY");

type Saved = AgentIdentity & { directory?: { uaid: string; registry: string; endpoint: string; registeredAt: string } };
let saved: Saved | null = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Saved) : null;
if (saved && saved.accountId !== accountId) throw new Error(`data/identity.json belongs to ${saved.accountId}`);

if (!saved) {
  const client = hederaClient();
  try {
    saved = await createAgentIdentity(client, network);
  } finally {
    client.close();
  }
  writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);
  console.log(`issued ${saved.did}`);
}
console.log(`DID  ${saved.did}\nUAID ${saved.uaid}`);

if (process.argv.includes("--register")) {
  const r = await registerInDirectory({
    accountId,
    privateKey,
    network,
    endpoint,
    identity: saved,
    ledgerTopic: process.env.HCS_LEDGER_TOPIC,
    decisionTopic: process.env.HCS_DECISION_TOPIC,
  });
  if (r.status === "registered") {
    saved.directory = { uaid: r.uaid, registry: "hashgraph-online", endpoint, registeredAt: new Date().toISOString() };
    writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);
    console.log(`registered in the HOL Registry Broker: ${r.uaid}`);
  } else if (r.status === "needs-credits") {
    console.log(`not registered: the broker needs ${r.shortfallCredits} more credits (${r.requiredCredits} required, ${r.availableCredits ?? 0} available, about ${r.estimatedHbar ?? "?"} HBAR)`);
    process.exitCode = 2;
  } else {
    console.log(`not registered: ${r.error}`);
    process.exitCode = 1;
  }
}
