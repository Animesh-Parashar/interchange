// S0: create the two HCS topics for the router account. Run once:
//   node --env-file=.env --import tsx scripts/create-topics.ts
import { TopicCreateTransaction } from "@hashgraph/sdk";
import { hederaClient } from "@ix/ledger";

const client = hederaClient();
const op = client.operatorPublicKey!;
for (const memo of ["interchange:ledger:v1", "interchange:decision:v1"]) {
  const tx = await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(op).execute(client);
  const rc = await tx.getReceipt(client);
  console.log(`${memo} -> ${rc.topicId} (tx ${tx.transactionId})`);
}
console.log("Put these in .env as HCS_LEDGER_TOPIC and HCS_DECISION_TOPIC");
client.close();
