// x402 paywall for Hono routes on Hedera.
//
// Order of operations for a paid request:
//   1. quote   - the route's price function prices this request (402 with `accepts` if unpaid)
//   2. verify  - the facilitator verifies the buyer's signed payment; nothing moves yet
//   3. handle  - the handler runs (e.g. buys upstream)
//   4. settle  - only if the handler succeeded; otherwise the payment is dropped unsettled
//
// Steps 2-4 use the library's default "authorization" flow: settlement happens after the
// handler and is cancelled when the handler responds with status >= 400.
import { createHash, randomUUID } from "node:crypto";
import type { Context, Handler } from "hono";
import {
  HTTPFacilitatorClient,
  x402HTTPResourceServer,
  x402ResourceServer,
  type FacilitatorClient,
  type RouteConfig,
} from "@x402/core/server";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, SettleResponse } from "@x402/core/types";
import { paymentMiddlewareFromHTTPServer } from "@x402/hono";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import {
  PAYMENT_IDENTIFIER,
  declarePaymentIdentifierExtension,
  extractPaymentIdentifier,
  paymentIdentifierResourceServerExtension,
} from "@x402/extensions/payment-identifier";
import { hashscanTx } from "@ix/shared";
import { MemoryIdempotencyStore, fromCached, toCached, type IdempotencyStore } from "./idempotency.ts";
import { QuoteError, assetId, quoteAsset, validateQuote, type PayAsset, type PriceQuote } from "./price.ts";

export type HederaNetwork = "hedera:testnet" | "hedera:mainnet";

/** A buyer payment that was settled on chain. */
export interface Settlement {
  txId: string;
  hashscan: string;
  payer: string;
  payTo: string;
  amount: string;
  asset: PayAsset;
  network: HederaNetwork;
  paymentId: string | null;
  /** One id for the buyer leg and every upstream leg of this request: the payment id when sent. */
  orderId: string;
  method: string;
  path: string;
  description: string;
}

/** The handler succeeded but settlement failed: the buyer was not charged, any upstream cost is ours. */
export interface SettlementFailure extends Omit<Settlement, "txId" | "hashscan" | "payer"> {
  reason: string;
  payer: string | null;
}

export interface PaywallOptions {
  /** Hedera account that receives buyer payments (0.0.x). Must be associated with any token quoted. */
  payTo: string;
  network?: HederaNetwork;
  /** Facilitator base URL(s); the first that supports the network is used. */
  facilitatorUrl?: string | string[];
  /** Custom facilitator clients (overrides facilitatorUrl). */
  facilitators?: FacilitatorClient[];
  store?: IdempotencyStore;
  maxTimeoutSeconds?: number;
  onSettled?: (s: Settlement) => void | Promise<void>;
  onSettleFailed?: (f: SettlementFailure) => void | Promise<void>;
}

export interface PaidRouteOptions {
  /** Prices this request. Several quotes are offered in order; buyers pay the first they support. */
  price: (c: Context) => PriceQuote | PriceQuote[] | Promise<PriceQuote | PriceQuote[]>;
  description: string;
  /** Runs after the buyer's payment is verified. Throw or return status >= 400 to leave the buyer uncharged. */
  handler: (c: Context) => Response | Promise<Response>;
  /** Listed in discovery when set, e.g. "GET /buy/:ensName". */
  route?: string;
  mimeType?: string;
  /** Require the payment-identifier extension on every payment (400 without it). */
  requirePaymentId?: boolean;
  onSettled?: (s: Settlement) => void | Promise<void>;
}

export interface PaidRouteInfo {
  method: string;
  path: string;
  description: string;
  mimeType: string;
}

export const HEADER_TX = "X-Payment-Transaction";
export const HEADER_PAYER = "X-Payment-Payer";
export const HEADER_CHARGED = "X-Payment-Charged";
export const DEFAULT_FACILITATOR = "https://api.testnet.blocky402.com";

/** Hono context key holding the order id of a paid request, set before the handler runs. */
export const ORDER_ID = "ix.orderId";

/** Order id of the paid request being handled, for recording its upstream purchases. */
export function orderIdOf(c: Context): string | undefined {
  return c.get(ORDER_ID) as string | undefined;
}

/** Idempotency fingerprint: the payment terms the buyer signed for, plus the resource. */
export function paymentFingerprint(method: string, path: string, accepted: PaymentPayload["accepted"]): string {
  const { scheme, network, asset, amount, payTo } = accepted;
  return createHash("sha256")
    .update(JSON.stringify([method.toUpperCase(), path, scheme, network, asset, amount, payTo]))
    .digest("hex");
}

function decodePayment(header: string | undefined): PaymentPayload | null {
  if (!header) return null;
  try {
    return decodePaymentSignatureHeader(header);
  } catch {
    return null;
  }
}

function notCharged(status: number, error: string, detail?: unknown): Response {
  const body = { error, charged: false, message: "Payment was verified but not settled: you were not charged.", detail };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", [HEADER_CHARGED]: "false" },
  });
}

async function readDetail(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return text || undefined;
  }
}

/**
 * Makes `res` the final response. Once the payment middleware has set `c.res`, Hono ignores a
 * returned Response, and assigning over it would merge the old headers in; so clear, then set.
 */
function detach(c: Context, res: Response): Response {
  c.res = undefined as unknown as Response;
  c.res = res;
  return res;
}

export class Paywall {
  readonly network: HederaNetwork;
  readonly payTo: string;
  readonly server: x402ResourceServer;
  readonly store: IdempotencyStore;
  readonly facilitatorUrls: string[];
  private readonly routes: PaidRouteInfo[] = [];
  private ready: Promise<void> | null = null;

  constructor(private readonly opts: PaywallOptions) {
    if (!/^\d+\.\d+\.\d+$/.test(opts.payTo)) throw new Error(`payTo must be a Hedera account id, got ${opts.payTo}`);
    this.network = opts.network ?? "hedera:testnet";
    this.payTo = opts.payTo;
    this.store = opts.store ?? new MemoryIdempotencyStore();
    const urls = opts.facilitatorUrl ?? DEFAULT_FACILITATOR;
    this.facilitatorUrls = opts.facilitators ? [] : Array.isArray(urls) ? urls : [urls];
    const clients = opts.facilitators ?? this.facilitatorUrls.map((url) => new HTTPFacilitatorClient({ url }));
    this.server = new x402ResourceServer(clients)
      .register(this.network, new ExactHederaScheme())
      .registerExtension(paymentIdentifierResourceServerExtension);
  }

  /** Loads the facilitator's supported kinds (fee payer). Retried on the next request after a failure. */
  init(): Promise<void> {
    this.ready ??= this.server.initialize().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  /** Paid routes registered with a `route`, for discovery. */
  listRoutes(): PaidRouteInfo[] {
    return [...this.routes];
  }

  /** Wraps a handler so it only runs for a verified payment and the payment settles only if it succeeds. */
  paid(route: PaidRouteOptions): Handler {
    const mimeType = route.mimeType ?? "application/json";
    if (route.route) {
      const [method, path] = route.route.trim().split(/\s+/);
      if (!method || !path) throw new Error(`route must look like "GET /path", got ${route.route}`);
      this.routes.push({ method: method.toUpperCase(), path, description: route.description, mimeType });
    }

    return async (c) => {
      const method = c.req.method;
      const path = c.req.path;

      // 1. Quote.
      let quotes: PriceQuote[];
      try {
        const q = await route.price(c);
        quotes = (Array.isArray(q) ? q : [q]).map(validateQuote);
        if (quotes.length === 0) throw new Error("price returned no quotes");
      } catch (e) {
        if (e instanceof QuoteError) return c.json({ error: e.message }, e.status);
        console.error("payin: price failed", e);
        return c.json({ error: "could not price this request" }, 500);
      }
      try {
        await this.init();
      } catch (e) {
        console.error("payin: facilitator unavailable", e);
        return c.json({ error: "payment facilitator unavailable" }, 503);
      }

      const config: RouteConfig = {
        accepts: quotes.map((q) => ({
          scheme: "exact",
          network: this.network,
          payTo: q.payTo ?? this.payTo,
          price: { amount: q.amount, asset: assetId(q.asset) },
          maxTimeoutSeconds: this.opts.maxTimeoutSeconds ?? 120,
        })),
        description: route.description,
        mimeType,
        extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(route.requirePaymentId ?? false) },
      };
      const middleware = paymentMiddlewareFromHTTPServer(new x402HTTPResourceServer(this.server, config), undefined, undefined, false);

      // 2. Idempotency.
      const payload = decodePayment(c.req.header("payment-signature") ?? c.req.header("x-payment"));
      const paymentId = payload ? extractPaymentIdentifier(payload) : null;
      const orderId = paymentId ?? `ord_${randomUUID().replace(/-/g, "")}`;
      if (payload) c.set(ORDER_ID, orderId);
      let idemKey: string | null = null;
      let fingerprint = "";
      if (payload && paymentId) {
        idemKey = `${method} ${path} ${paymentId}`;
        fingerprint = paymentFingerprint(method, path, payload.accepted);
        const r = await this.store.reserve(idemKey, fingerprint);
        if (!r.ok) {
          if (r.entry.fingerprint !== fingerprint)
            return c.json({ error: "payment identifier already used with different payment terms" }, 409);
          if (r.entry.state === "pending") return c.json({ error: "a payment with this identifier is in progress" }, 409);
          return fromCached(r.entry.response);
        }
      }

      // 3. Verify, run the handler, settle on success (library flow).
      let handlerStatus: number | null = null;
      const next = async () => {
        let res: Response;
        try {
          res = await route.handler(c);
        } catch (e) {
          console.error("payin: handler failed", e);
          res = notCharged(502, "upstream purchase failed", e instanceof Error ? e.message : String(e));
        }
        if (res.status >= 400 && res.headers.get(HEADER_CHARGED) !== "false") {
          res = notCharged(res.status, "request failed", await readDetail(res));
        }
        handlerStatus = res.status;
        c.res = res;
      };

      let res: Response;
      try {
        res = (await middleware(c, next)) ?? c.res;
      } catch (e) {
        if (idemKey) await this.store.release(idemKey);
        throw e;
      }

      const settleHeader = res.headers.get("PAYMENT-RESPONSE");
      let settle: SettleResponse | null = null;
      if (settleHeader) {
        try {
          settle = decodePaymentResponseHeader(settleHeader);
        } catch {
          settle = null;
        }
      }

      const base = payload && {
        payTo: payload.accepted.payTo,
        amount: payload.accepted.amount,
        asset: quoteAsset(payload.accepted.asset),
        network: this.network,
        paymentId,
        orderId,
        method,
        path,
        description: route.description,
      };

      // 4a. Settled: expose the tx id, record it, cache for replays.
      if (handlerStatus !== null && handlerStatus < 400 && settle?.success && settle.transaction && base) {
        // Buffer into a fresh Response: the settled body is small and must not be a half-read stream.
        const { cached, response } = await toCached(res, {
          [HEADER_TX]: settle.transaction,
          [HEADER_PAYER]: settle.payer ?? "",
          [HEADER_CHARGED]: "true",
        });
        res = response;
        const s: Settlement = {
          ...base,
          txId: settle.transaction,
          hashscan: hashscanTx(settle.transaction, this.network === "hedera:mainnet" ? "mainnet" : "testnet"),
          payer: settle.payer ?? "unknown",
        };
        if (idemKey) await this.store.complete(idemKey, fingerprint, cached);
        for (const hook of [this.opts.onSettled, route.onSettled]) {
          try {
            await hook?.(s);
          } catch (e) {
            console.error("payin: onSettled hook failed", e);
          }
        }
        return detach(c, res);
      }

      // 4b. Not settled: the buyer may retry with the same identifier.
      if (idemKey) await this.store.release(idemKey);
      if (handlerStatus !== null && handlerStatus < 400 && base) {
        const reason = settle?.errorReason ?? `settlement failed (${res.status})`;
        try {
          await this.opts.onSettleFailed?.({ ...base, reason, payer: settle?.payer ?? null });
        } catch (e) {
          console.error("payin: onSettleFailed hook failed", e);
        }
        const detail = await readDetail(res);
        return detach(c, notCharged(402, "settlement failed", { reason, response: detail }));
      }
      return detach(c, res);
    };
  }
}

export function createPaywall(opts: PaywallOptions): Paywall {
  return new Paywall(opts);
}
