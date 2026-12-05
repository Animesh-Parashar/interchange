// Builds the signed x402 payment for one chosen option, using the router's Hedera key.
import { x402Client } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner, inspectHederaTransaction, PrivateKey } from "@x402/hedera";
import { appendPaymentIdentifierToExtensions } from "@x402/extensions/payment-identifier";
import type { PaymentRequiredInfo, Requirement } from "./requirements.ts";

export interface SignedPayment {
  /** Header(s) to attach to the paid request (PAYMENT-SIGNATURE for v2, X-PAYMENT for v1). */
  headers: Record<string, string>;
  /** Hedera transaction id of the signed transfer; it is the settlement id once submitted. */
  txId: string;
  /** After this the signed transfer can no longer reach consensus. */
  validUntilMs: number;
  paymentId?: string;
}

export interface PaymentSigner {
  readonly account: string;
  sign(info: PaymentRequiredInfo, index: number, requirement: Requirement, opts: { paymentId?: string }): Promise<SignedPayment>;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");

/** Hedera transfers carry a 120 s valid duration from the transaction id's valid start. */
const VALID_DURATION_MS = 120_000;

export function hederaSigner(
  accountId = process.env.HEDERA_ACCOUNT_ID,
  privateKeyHex = process.env.HEDERA_PRIVATE_KEY,
  network = process.env.X402_NETWORK ?? "hedera:testnet",
): PaymentSigner {
  if (!accountId || !privateKeyHex) throw new Error("HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY must be set");
  const key = PrivateKey.fromStringECDSA(privateKeyHex.replace(/^0x/, ""));
  const signer = createClientHederaSigner(accountId, key, { network });
  const scheme = new ExactHederaScheme(signer);

  return {
    account: accountId,
    async sign(info, index, requirement, opts) {
      let payload: Record<string, unknown>;
      let transaction: string;
      if (info.x402Version === 2) {
        // The seller matches `accepted` against its own terms, so pass its entry unchanged.
        const accepted = (info.raw.accepts as PaymentRequirements[])[index]!;
        const required = { ...(info.raw as unknown as PaymentRequired), accepts: [accepted] };
        const client = new x402Client()
          .register(network as `${string}:${string}`, scheme)
          // The library allows only USDC up to $1 by default; allow exactly this option instead.
          .setSpendControls({
            maxAmountPerPayment: false,
            allowedAssets: [{ network: requirement.network as `${string}:${string}`, asset: requirement.asset, maxAmountPerPayment: requirement.amount }],
          });
        const p = await client.createPaymentPayload(required);
        if (opts.paymentId) {
          const ext = structuredClone({ ...(info.extensions ?? {}), ...(p.extensions ?? {}) });
          p.extensions = appendPaymentIdentifierToExtensions(ext, opts.paymentId);
        }
        payload = p as unknown as Record<string, unknown>;
        transaction = String((p.payload as { transaction?: unknown }).transaction);
      } else {
        const p = await scheme.createPaymentPayload(1, requirement as unknown as PaymentRequirements);
        const rawNetwork = String(((info.raw.accepts as any[])[index] as { network?: string }).network);
        payload = { x402Version: 1, scheme: requirement.scheme, network: rawNetwork, payload: p.payload };
        transaction = String((p.payload as { transaction?: unknown }).transaction);
      }

      // Check what was signed before it leaves: one transfer, exactly `amount` to `payTo`.
      const tx = inspectHederaTransaction(transaction);
      if (tx.hasNonTransferOperations) throw new Error("signed payment is not a plain transfer");
      const entries = requirement.asset === "0.0.0" ? tx.hbarTransfers : (tx.tokenTransfers[requirement.asset] ?? []);
      const credit = entries.filter((e) => e.accountId === requirement.payTo).reduce((s, e) => s + BigInt(e.amount), 0n);
      if (credit !== BigInt(requirement.amount)) throw new Error(`signed payment credits ${credit}, expected ${requirement.amount}`);

      const validStart = Number(/@(\d+)\./.exec(tx.transactionId)?.[1] ?? 0) * 1000;
      const header = info.x402Version === 2 ? "PAYMENT-SIGNATURE" : "X-PAYMENT";
      return {
        headers: { [header]: b64(payload) },
        txId: tx.transactionId,
        validUntilMs: validStart + VALID_DURATION_MS,
        paymentId: opts.paymentId,
      };
    },
  };
}
