// Per-seller request shaping: method, required query params, JSON bodies.
// An adapter can refuse a request before anything is fetched or paid.
import type { Seller } from "@ix/shared";

export interface BuyRequest {
  query?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface PreparedRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface SellerAdapter {
  prepare(seller: Seller, req: BuyRequest): PreparedRequest | { error: string };
}

/** GET with query params merged over the catalogue URL; POST sends `body` as JSON. */
export const defaultAdapter: SellerAdapter = {
  prepare(seller, req) {
    const url = new URL(seller.endpoint);
    for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { accept: "application/json", ...(req.headers ?? {}) };
    if (seller.method === "POST") {
      headers["content-type"] ??= "application/json";
      return { url: url.toString(), method: "POST", headers, body: JSON.stringify(req.body ?? {}) };
    }
    return { url: url.toString(), method: "GET", headers };
  },
};

/** Refuse unless the listed query params are present (in the request or the catalogue URL). */
export function requireQuery(...names: string[]): SellerAdapter {
  return {
    prepare(seller, req) {
      const p = defaultAdapter.prepare(seller, req) as PreparedRequest;
      const missing = names.filter((n) => !new URL(p.url).searchParams.get(n));
      return missing.length ? { error: `${seller.name} needs query param(s): ${missing.join(", ")}` } : p;
    },
  };
}

/** POST a JSON body built from the request; `build` returns a string to refuse. */
export function jsonBody(build: (req: BuyRequest) => unknown | string): SellerAdapter {
  return {
    prepare(seller, req) {
      const body = build(req);
      if (typeof body === "string") return { error: `${seller.name}: ${body}` };
      return defaultAdapter.prepare({ ...seller, method: "POST" }, { ...req, body });
    },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Adapters by seller label (the first label of its ENS name). */
export const ADAPTERS: Record<string, SellerAdapter> = {
  // Naysayer rules on a swap intent: { intent: { kind, tokenIn, tokenOut, amountIn, minAmountOut, target, deadline, ... } }
  naysayer: jsonBody((req) => {
    const b = req.body;
    const intent = isObj(b) && isObj(b.intent) ? b.intent : b;
    if (!isObj(intent) || typeof intent.kind !== "string") return "body must carry a swap intent with a kind";
    return { intent: { ...intent, deadline: intent.deadline ?? Math.floor(Date.now() / 1000) + 300 } };
  }),
  // PaidCheck checks whether a resource's payTo belongs to its owner: { resourceUrl, requirement? }
  paidcheck: jsonBody((req) => {
    const b = req.body;
    if (!isObj(b) || typeof b.resourceUrl !== "string") return "body must carry resourceUrl";
    return b;
  }),
  shopper: requireQuery("url"),
  "alih-pnl": requireQuery("account"),
  provenue: requireQuery("account"),
};

export const sellerLabel = (seller: Pick<Seller, "ens">) => seller.ens.split(".")[0] ?? seller.ens;

export function adapterFor(seller: Seller, extra: Record<string, SellerAdapter> = {}): SellerAdapter {
  const label = sellerLabel(seller);
  return extra[label] ?? ADAPTERS[label] ?? defaultAdapter;
}
