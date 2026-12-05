import { AccountId, Client, PrivateKey } from "@hashgraph/sdk";

export function hederaClient() {
  const id = process.env.HEDERA_ACCOUNT_ID;
  const key = process.env.HEDERA_PRIVATE_KEY;
  if (!id || !key) throw new Error("HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY must be set (see .env.example)");
  const net = process.env.HEDERA_NETWORK ?? "testnet";
  const client = net === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  client.setOperator(AccountId.fromString(id), PrivateKey.fromStringECDSA(key.replace(/^0x/, "")));
  return client;
}
