export const MIRROR = {
  testnet: "https://testnet.mirrornode.hedera.com",
  mainnet: "https://mainnet.mirrornode.hedera.com",
} as const;

/** 0.0.123@1700000000.000000001 -> 0.0.123-1700000000-000000001 (mirror node form) */
export function txIdToMirror(txId: string): string {
  const [acct, ts] = txId.split("@");
  if (!acct || !ts) throw new Error(`bad txId ${txId}`);
  const [s, n] = ts.split(".");
  return `${acct}-${s}-${n}`;
}

export function hashscanTx(txId: string, network: "testnet" | "mainnet" = "testnet"): string {
  return `https://hashscan.io/${network}/transaction/${encodeURIComponent(txId)}`;
}

export const TINYBAR_PER_HBAR = 100_000_000n;
