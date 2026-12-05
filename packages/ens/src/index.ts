// ENSv2 seller names for Interchange: one subname and one PermissionedResolver per seller.
import type { Address, Hash } from "viem";
import type { Seller } from "@ix/shared";
import { createEnsReader, createEnsWriter, type EnsWriter } from "./client.ts";
import * as names from "./names.ts";
import type { RouterOnlyKey, SellerListing } from "./records.ts";
import { createSellerResolver, type SellerResolver } from "./resolve.ts";

export * from "./abi.ts";
export * from "./claim.ts";
export * from "./client.ts";
export * from "./encoding.ts";
export * from "./records.ts";
export * from "./names.ts";
export * from "./resolve.ts";

/** Router operations bound to one writer (router key). */
export function ensRouter(w: EnsWriter = createEnsWriter()) {
  return {
    writer: w,
    createSellerSubname: (label: string, seller: SellerListing) => names.createSellerSubname(w, label, seller),
    grantSellerRoles: (label: string, sellerEvm: Address) => names.grantSellerRoles(w, label, sellerEvm),
    setRouterRecord: (label: string, key: RouterOnlyKey, value: string) => names.setRouterRecord(w, label, key, value),
    setRouterRecords: (label: string, records: Partial<Record<RouterOnlyKey, string>>) =>
      names.setRouterRecords(w, label, records),
    pruneSeller: (label: string): Promise<Hash> => names.pruneSeller(w, label),
  };
}

let defaultResolver: SellerResolver | undefined;

/** Resolve a seller subname with the env-configured reader and a short TTL cache (ENS_CACHE_TTL_MS, default 30s). */
export function resolveSeller(ensName: string): Promise<Seller | null> {
  defaultResolver ??= createSellerResolver(createEnsReader());
  return defaultResolver.resolveSeller(ensName);
}
