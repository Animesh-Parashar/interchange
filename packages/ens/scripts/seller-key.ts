// Load a seller's Hedera ECDSA key for the claim and seller-edit commands.
// The key comes from SELLER_PRIVATE_KEY or from a key file (KEY=VALUE lines) given with --key-file
// or SELLER_KEY_FILE. Keep that file outside the repository.
import { readFileSync } from "node:fs";
import { parseEcdsaPrivateKey } from "../src/index.ts";

export type SellerKey = { privateKey: `0x${string}`; hederaAccount?: string };

function readKeyFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
  return out;
}

export function loadSellerKey(keyFile?: string): SellerKey {
  const file = keyFile ?? process.env.SELLER_KEY_FILE;
  const vars = file ? readKeyFile(file) : {};
  const raw = vars.SELLER_PRIVATE_KEY ?? process.env.SELLER_PRIVATE_KEY;
  if (!raw) throw new Error("set SELLER_PRIVATE_KEY or pass --key-file with a SELLER_PRIVATE_KEY=... line");
  const hederaAccount = vars.SELLER_HEDERA_ACCOUNT ?? process.env.SELLER_HEDERA_ACCOUNT;
  return { privateKey: parseEcdsaPrivateKey(raw), ...(hederaAccount ? { hederaAccount } : {}) };
}
