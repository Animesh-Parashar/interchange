// Parse an x402 402 answer (v2 PAYMENT-REQUIRED header or v1 JSON body) and check it
// against the catalogue entry before anything is signed.
import type { Seller } from "@ix/shared";

export const HBAR_X402_ASSET = "0.0.0";

/** One payment option, normalised to the v2 field names. */
export interface Requirement {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

export interface PaymentRequiredInfo {
  x402Version: 1 | 2;
  accepts: Requirement[];
  resource?: unknown;
  extensions?: Record<string, unknown>;
  /** The decoded object as the seller sent it, used to build the payment. */
  raw: Record<string, unknown>;
}

/** Catalogue asset ("HBAR" or an HTS id) to the x402 asset id. */
export function toX402Asset(asset: string): string {
  return asset.toUpperCase() === "HBAR" ? HBAR_X402_ASSET : asset;
}

/** x402 asset id to the catalogue form. */
export function fromX402Asset(asset: string): string {
  return asset === HBAR_X402_ASSET ? "HBAR" : asset;
}

/** v1 used dashed network names. */
export function normaliseNetwork(network: string): string {
  const m = /^hedera-(testnet|mainnet)$/.exec(network);
  return m ? `hedera:${m[1]}` : network;
}

function decodeBase64Json(value: string): Record<string, unknown> {
  const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("PAYMENT-REQUIRED does not decode to a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" || typeof v === "bigint" ? String(v) : "";
}

function normaliseRequirement(r: Record<string, unknown>): Requirement {
  return {
    scheme: str(r.scheme),
    network: normaliseNetwork(str(r.network)),
    amount: str(r.amount ?? r.maxAmountRequired),
    asset: str(r.asset),
    payTo: str(r.payTo),
    maxTimeoutSeconds: Number(r.maxTimeoutSeconds ?? 60),
    extra: (r.extra && typeof r.extra === "object" ? r.extra : {}) as Record<string, unknown>,
  };
}

/** Read the payment terms from a 402 response. Returns null if none are present. */
export function parsePaymentRequired(getHeader: (name: string) => string | null, body: unknown): PaymentRequiredInfo | null {
  let raw: Record<string, unknown> | null = null;
  const header = getHeader("PAYMENT-REQUIRED");
  if (header) raw = decodeBase64Json(header);
  else if (body && typeof body === "object" && Array.isArray((body as any).accepts)) raw = body as Record<string, unknown>;
  if (!raw) return null;
  const version = Number(raw.x402Version ?? (header ? 2 : 1)) === 1 ? 1 : 2;
  const accepts = Array.isArray(raw.accepts) ? raw.accepts.filter((a) => a && typeof a === "object").map(normaliseRequirement) : [];
  return {
    x402Version: version,
    accepts,
    resource: raw.resource,
    extensions: raw.extensions && typeof raw.extensions === "object" ? (raw.extensions as Record<string, unknown>) : undefined,
    raw,
  };
}

export type Selection = { ok: true; requirement: Requirement; index: number } | { ok: false; reason: string };

const describe = (r: Requirement) => `${r.amount} ${fromX402Asset(r.asset)} to ${r.payTo} on ${r.network} (${r.scheme})`;

/**
 * Pick the option to pay. The seller may ask the catalogue price or less, in the catalogue
 * asset, to the catalogue payTo, on our network. Anything else is refused with a reason.
 */
export function selectRequirement(info: PaymentRequiredInfo, seller: Pick<Seller, "price" | "asset" | "payTo">, network: string): Selection {
  if (info.accepts.length === 0) return { ok: false, reason: "402 carries no payment options" };
  const asset = toX402Asset(seller.asset);
  const usable = info.accepts
    .map((r, index) => ({ r, index }))
    .filter(({ r }) => r.scheme === "exact" && r.network === network && r.asset === asset)
    .filter(({ r }) => (r.extra.assetTransferMethod ?? "cryptoTransfer") === "cryptoTransfer");
  if (usable.length === 0) {
    return {
      ok: false,
      reason: `no exact ${seller.asset} option on ${network}; seller offers ${info.accepts.map(describe).join("; ")}`,
    };
  }
  const toPayee = usable.filter(({ r }) => r.payTo === seller.payTo);
  if (toPayee.length === 0) {
    return { ok: false, reason: `payTo mismatch: seller asks payment to ${usable[0]!.r.payTo}, catalogue says ${seller.payTo}` };
  }
  const limit = BigInt(seller.price);
  const valid = toPayee.filter(({ r }) => /^\d+$/.test(r.amount));
  if (valid.length === 0) return { ok: false, reason: `seller amount is not an integer: ${toPayee[0]!.r.amount}` };
  valid.sort((a, b) => (BigInt(a.r.amount) < BigInt(b.r.amount) ? -1 : 1));
  const best = valid[0]!;
  if (BigInt(best.r.amount) > limit) {
    return { ok: false, reason: `price above catalogue: seller asks ${best.r.amount}, catalogue price is ${seller.price} (${seller.asset})` };
  }
  if (BigInt(best.r.amount) <= 0n) return { ok: false, reason: "seller amount is zero" };
  if (typeof best.r.extra.feePayer !== "string") return { ok: false, reason: "seller's option has no extra.feePayer" };
  return { ok: true, requirement: best.r, index: best.index };
}

/** True if the seller declared the payment-identifier extension. */
export function declaresPaymentIdentifier(info: PaymentRequiredInfo): boolean {
  return Boolean(info.extensions && "payment-identifier" in info.extensions);
}
