// Write ledger lines for the router's past payments to the HCS ledger topic, once.
//   pnpm ledger:backfill            # show what would be written
//   pnpm ledger:backfill --write    # write it
// Idempotent: any transaction id already on the topic is skipped.
import { hashscanTx } from "@ix/shared";
import { labellerFromEnv, ledgerMirror, parseLedgerMessages, planBackfill, recorderFromEnv } from "../src/index.ts";

const account = process.env.HEDERA_ACCOUNT_ID;
const topic = process.env.HCS_LEDGER_TOPIC;
if (!account || !topic) throw new Error("set HEDERA_ACCOUNT_ID and HCS_LEDGER_TOPIC");
const write = process.argv.includes("--write");

const mirror = ledgerMirror();
const labeller = labellerFromEnv(mirror.accountByEvm);
await labeller.ready();
const [transactions, messages] = await Promise.all([mirror.accountTransactions(account), mirror.topicMessages(topic)]);
const onTopic = parseLedgerMessages(messages).lines.map((l) => l.line.txId);
const plan = planBackfill({ account, transactions, recordedTxIds: onTopic, labeller });

console.log(`${onTopic.length} lines already on ${topic}; ${plan.lines.length} to write; ${plan.skipped.length} skipped`);
for (const s of plan.skipped) console.log(`  skip ${s.txId}: ${s.reason}`);
for (const l of plan.lines) console.log(`  ${l.type.padEnd(4)} ${l.label.padEnd(8)} ${l.amount.padStart(10)} ${l.asset} ${l.counterparty} ${l.txId} order ${l.orderId}`);

if (!write || plan.lines.length === 0) {
  if (plan.lines.length) console.log("dry run: pass --write to submit");
  process.exit(0);
}
const recorder = recorderFromEnv();
if (!recorder) throw new Error("set HEDERA_PRIVATE_KEY and HCS_DECISION_TOPIC to write");
const results = await Promise.all(plan.lines.map((l) => recorder.write(l)));
await recorder.flush();
let failed = 0;
for (const [i, r] of results.entries()) {
  const l = plan.lines[i]!;
  if (r.ok) console.log(`  #${r.sequenceNumber} ${l.type} ${l.txId} -> ${hashscanTx(r.txId)}`);
  else {
    failed++;
    console.log(`  FAILED ${l.type} ${l.txId}: ${r.error}`);
  }
}
process.exit(failed ? 1 : 0);
