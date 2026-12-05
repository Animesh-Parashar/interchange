// HTTP surface types shared by apps/api and apps/web.
import { z } from "zod";
import { Asset, PayerLabel } from "./hcs.ts";

export const Category = z.enum(["price-signal", "risk", "pool-health", "other"]);
export type Category = z.infer<typeof Category>;

export const SellerStatus = z.enum(["live", "probation", "pruned", "unverified"]);

export const Seller = z.object({
  ens: z.string(), // e.g. spread.interchange.eth
  name: z.string(),
  endpoint: z.string().url(),
  method: z.enum(["GET", "POST"]).default("GET"),
  price: z.string(), // smallest unit
  asset: Asset,
  payTo: z.string(), // Hedera account id
  category: Category,
  reliability: z.object({
    probes: z.number().int(),
    success: z.number(), // 0..1
    lastOk: z.string().nullable(),
    consecutiveFails: z.number().int(),
  }),
  status: SellerStatus,
  repo: z.string().optional(),
  own: z.boolean().default(false), // our labelled fallback seller
});
export type Seller = z.infer<typeof Seller>;

export const TapeEntry = z.object({
  ts: z.string(),
  orderId: z.string(),
  kind: z.enum(["QUOTE", "FILL", "FAIL", "REFUND"]),
  side: z.enum(["buy", "sell"]), // sell = to our buyer, buy = from upstream seller
  ens: z.string().optional(),
  amount: z.string(),
  asset: Asset,
  txId: z.string().optional(),
  label: PayerLabel.optional(),
});
export type TapeEntry = z.infer<typeof TapeEntry>;

export const ClaimRequest = z.object({
  ens: z.string(),
  hederaAccount: z.string(),
  evmAddress: z.string(),
  signature: z.string(), // ENSIP-28 EIP-712 consent
});
export type ClaimRequest = z.infer<typeof ClaimRequest>;
