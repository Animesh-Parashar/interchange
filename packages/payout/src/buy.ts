// Buy one seller's output over x402: fetch, read the 402, check it against the catalogue,
// reserve against spend caps, sign one payment, and retry only with that same payment.
import { randomUUID } from "node:crypto";
import type { Seller } from "@ix/shared";
import { adapterFor, type BuyRequest, type PreparedRequest, type SellerAdapter } from "./adapters.ts";
import type { SpendCaps } from "./caps.ts";
import { mirrorClient, waitForSettlement, type MirrorClient, type Settlement } from "./mirror.ts";
import { declaresPaymentIdentifier, fromX402Asset, parsePaymentRequired, selectRequirement } from "./requirements.ts";
import type { PaymentSigner, SignedPayment } from "./signer.ts";

export interface BuyOptions {
  signer: PaymentSigner;
  caps: SpendCaps;
  mirror?: MirrorClient;
  fetch?: typeof fetch;
  /** CAIP-2 network to pay on. Default X402_NETWORK or hedera:testnet. */
  network?: string;
  adapters?: Record<string, SellerAdapter>;
  /** Per HTTP request. Default 20 s. */
  timeoutMs?: number;
  /** Retries of the paid request, each with the same signed payment. Default 1. */
  retries?: number;
  /** Mirror polling before a retry or a final verdict. */
  mirrorWait?: { timeoutMs?: number; intervalMs?: number };
  /** After a paid 2xx, wait for the mirror node to confirm the transfer. */
  confirm?: boolean;
}

export interface BuyResult {
  ok: boolean;
  status: number;
  body: unknown;
  txId?: string;
  /** Amount paid in the smallest unit ("0" if nothing was paid). */
  amount: string;
  asset: string;
  payTo: string;
  latencyMs: number;
  /** Set when we declined to pay; nothing was signed. */
  refused?: string;
  error?: string;
  paymentId?: string;
  settlement?: Settlement["state"];
  attempts: number;
}

const RETRYABLE = (status: number) => status === 408 || status === 429 || status >= 500;

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function settleTxId(res: Response): { txId?: string; success?: boolean } {
  const h = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  if (!h) return {};
  try {
    const r = JSON.parse(Buffer.from(h, "base64").toString("utf8")) as { transaction?: string; success?: boolean };
    return { txId: r.transaction || undefined, success: r.success };
  } catch {
    return {};
  }
}

export async function buy(seller: Seller, req: BuyRequest, opts: BuyOptions): Promise<BuyResult> {
  const t0 = Date.now();
  const doFetch = opts.fetch ?? fetch;
  const mirror = opts.mirror ?? mirrorClient(undefined, doFetch);
  const network = opts.network ?? process.env.X402_NETWORK ?? "hedera:testnet";
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let attempts = 0;
  const base = { amount: "0", asset: seller.asset, payTo: seller.payTo };
  const done = (r: Omit<BuyResult, "latencyMs" | "attempts" | "amount" | "asset" | "payTo"> & Partial<BuyResult>): BuyResult => ({
    ...base,
    ...r,
    latencyMs: Date.now() - t0,
    attempts,
  });

  const prepared = adapterFor(seller, opts.adapters).prepare(seller, req);
  if ("error" in prepared) return done({ ok: false, status: 0, body: null, refused: prepared.error });

  const send = (p: PreparedRequest, extra: Record<string, string> = {}) => {
    attempts++;
    return doFetch(p.url, {
      method: p.method,
      headers: { ...p.headers, ...extra },
      body: p.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  };

  // 1. Unpaid request.
  let first: Response;
  try {
    first = await send(prepared);
  } catch (e) {
    return done({ ok: false, status: 0, body: null, error: `request failed: ${(e as Error).message}` });
  }
  const firstBody = await readBody(first);
  if (first.status !== 402) return done({ ok: first.ok, status: first.status, body: firstBody });

  // 2. Terms, checked against the catalogue.
  let info;
  try {
    info = parsePaymentRequired((n) => first.headers.get(n), firstBody);
  } catch (e) {
    return done({ ok: false, status: 402, body: firstBody, refused: `unreadable 402: ${(e as Error).message}` });
  }
  if (!info) return done({ ok: false, status: 402, body: firstBody, refused: "402 without x402 payment terms" });
  const pick = selectRequirement(info, seller, network);
  if (!pick.ok) return done({ ok: false, status: 402, body: firstBody, refused: pick.reason });
  const r = pick.requirement;
  const paid = { amount: r.amount, asset: fromX402Asset(r.asset), payTo: r.payTo };
  const expect = { payTo: r.payTo, asset: r.asset, amount: r.amount };

  // 3. Caps.
  const reservation = await opts.caps.reserve(seller.ens, paid.asset, BigInt(r.amount));
  if (!reservation.ok) return done({ ok: false, status: 402, body: firstBody, refused: reservation.reason });

  // 4. One signed payment for this whole call.
  const paymentId = declaresPaymentIdentifier(info) ? `ix_${randomUUID().replace(/-/g, "")}` : undefined;
  let signed: SignedPayment;
  try {
    signed = await opts.signer.sign(info, pick.index, r, { paymentId });
  } catch (e) {
    await reservation.release();
    return done({ ok: false, status: 402, body: firstBody, error: `signing failed: ${(e as Error).message}` });
  }
  const withPay = { ...paid, paymentId };

  // 5. Paid request; a retry re-sends the same signed transfer, never a new one.
  const retries = opts.retries ?? 1;
  let lastStatus = 0;
  let lastBody: unknown = null;
  let lastError: string | undefined;
  for (let attempt = 0; ; attempt++) {
    let res: Response | undefined;
    try {
      res = await send(prepared, signed.headers);
      lastStatus = res.status;
      lastBody = await readBody(res);
      lastError = undefined;
    } catch (e) {
      lastStatus = 0;
      lastError = `paid request failed: ${(e as Error).message}`;
    }

    if (res?.ok) {
      const s = settleTxId(res);
      const txId = s.txId ?? signed.txId;
      let settlement: Settlement["state"] | undefined;
      if (opts.confirm) settlement = (await waitForSettlement(mirror, txId, expect, opts.mirrorWait)).state;
      return done({ ok: true, status: res.status, body: lastBody, txId, settlement, ...withPay });
    }

    const retryable = !res || RETRYABLE(res.status);
    // Before deciding anything, ask the mirror node whether the transfer went through.
    const s = await waitForSettlement(mirror, signed.txId, expect, opts.mirrorWait);
    const settled = s.state === "settled";
    const stillValid = Date.now() < signed.validUntilMs - 5_000;

    if (attempt < retries && retryable && (settled || (s.state === "pending" && stillValid))) continue;

    // Free the reserved amount only when the transfer can no longer land.
    const expired = Date.now() > signed.validUntilMs + 10_000;
    if (s.state === "failed" || (s.state === "pending" && expired)) await reservation.release();
    const why = lastError ?? `seller answered ${lastStatus} after payment`;
    return done({
      ok: false,
      status: lastStatus,
      body: lastBody,
      txId: settled || s.state === "mismatch" ? signed.txId : undefined,
      error: settled ? `${why}; payment settled (${signed.txId}) without delivery` : `${why}; payment ${s.state}`,
      settlement: s.state,
      ...(settled ? withPay : { paymentId }),
    });
  }
}
