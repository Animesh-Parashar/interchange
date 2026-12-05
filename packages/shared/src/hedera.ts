export const MIRROR = {
  testnet: "https://testnet.mirrornode.hedera.com",
  mainnet: "https://mainnet.mirrornode.hedera.com",
} as const;

const TX_ID = /^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d{1,9})$/;

/**
 * 0.0.123@1700000000.000000001 -> 0.0.123-1700000000-000000001 (mirror node form).
 * Also accepts the mirror form itself; nanos are zero-padded to nine digits.
 */
export function txIdToMirror(txId: string): string {
  const m = TX_ID.exec(txId.trim());
  if (!m) throw new Error(`bad txId ${txId}`);
  return `${m[1]}-${m[2]}-${m[3]!.padStart(9, "0")}`;
}

/** Account that paid for (and so prefixes) a transaction id. For x402 this is the facilitator. */
export function txIdPayer(txId: string): string {
  return txIdToMirror(txId).split("-")[0]!;
}

const CONSENSUS_TS = /^\d+\.\d{1,9}$/;

/**
 * HashScan link for a transaction. Pass the consensus timestamp (e.g. "1796493047.035003104")
 * for a link that always resolves; a transaction id is still accepted.
 */
export function hashscanTx(txIdOrTimestamp: string, network: "testnet" | "mainnet" = "testnet"): string {
  const ref = CONSENSUS_TS.test(txIdOrTimestamp) ? txIdOrTimestamp : encodeURIComponent(txIdOrTimestamp);
  return `https://hashscan.io/${network}/transaction/${ref}`;
}

export const TINYBAR_PER_HBAR = 100_000_000n;
