// Identify a buyer's payment before it settles: its payment-identifier, or the Hedera
// transaction id of the transfer the buyer signed (which becomes the settlement id).
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { extractPaymentIdentifier } from "@x402/extensions/payment-identifier";
import { inspectHederaTransaction } from "@x402/hedera";

export function buyerPaymentRef(header: string | undefined | null): { paymentId: string | null; txId: string | null } | null {
  if (!header) return null;
  try {
    const payload = decodePaymentSignatureHeader(header);
    const paymentId = extractPaymentIdentifier(payload);
    const tx = (payload.payload as { transaction?: unknown } | undefined)?.transaction;
    let txId: string | null = null;
    if (typeof tx === "string") {
      try {
        txId = inspectHederaTransaction(tx).transactionId;
      } catch {
        txId = null;
      }
    }
    return { paymentId: paymentId ?? null, txId };
  } catch {
    return null;
  }
}
