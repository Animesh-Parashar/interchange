// Prices quoted to buyers, in the smallest unit of the asset.
import { TINYBAR_PER_HBAR } from "@ix/shared";

/** HBAR or an HTS token id such as "0.0.429274". */
export type PayAsset = "HBAR" | (string & {});

export interface PriceQuote {
  /** Integer string in the asset's smallest unit (tinybar for HBAR, base units for tokens). */
  amount: string;
  asset: PayAsset;
  /** Receiving account for this quote; defaults to the paywall's payTo. */
  payTo?: string;
}

export const HBAR_ASSET_ID = "0.0.0";
export const USDC_TESTNET = "0.0.429274";
export const USDC_DECIMALS = 6;

/** x402 asset id for a quote asset ("HBAR" -> "0.0.0"). */
export function assetId(asset: PayAsset): string {
  return asset === "HBAR" ? HBAR_ASSET_ID : asset;
}

/** Quote asset for an x402 asset id ("0.0.0" -> "HBAR"). */
export function quoteAsset(id: string): PayAsset {
  return id === HBAR_ASSET_ID ? "HBAR" : id;
}

/**
 * Quotes for a US-dollar price: USDC first (exact), then HBAR at the given HBAR/USD rate.
 * x402 clients pay the first entry they support, so USDC is preferred and HBAR is the fallback.
 * Without a rate only USDC is offered.
 */
export function usdQuotes(usd: number, opts: { hbarUsd?: number; usdc?: string } = {}): PriceQuote[] {
  if (!(usd > 0)) throw new Error(`usd price must be positive, got ${usd}`);
  const quotes: PriceQuote[] = [
    { amount: String(Math.ceil(usd * 10 ** USDC_DECIMALS)), asset: opts.usdc ?? USDC_TESTNET },
  ];
  if (opts.hbarUsd && opts.hbarUsd > 0) {
    const tinybar = Math.ceil((usd / opts.hbarUsd) * Number(TINYBAR_PER_HBAR));
    quotes.push({ amount: String(tinybar), asset: "HBAR" });
  }
  return quotes;
}

/** Raised from a price function to refuse a request before any payment, e.g. an unknown seller. */
export class QuoteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 422 | 503 = 400,
  ) {
    super(message);
    this.name = "QuoteError";
  }
}

export function validateQuote(q: PriceQuote): PriceQuote {
  if (!/^[1-9]\d*$/.test(q.amount)) throw new Error(`quote amount must be a positive integer string, got ${q.amount}`);
  if (q.asset !== "HBAR" && !/^\d+\.\d+\.\d+$/.test(q.asset)) throw new Error(`bad quote asset ${q.asset}`);
  return q;
}
