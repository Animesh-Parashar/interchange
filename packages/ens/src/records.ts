// Which records a seller subname carries, and who may write them.
import { encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import {
  ENS_DATA,
  ENS_TEXT,
  ROUTER_ONLY_TEXT,
  SELLER_EDITABLE_TEXT,
  type Seller,
} from "@ix/shared";
import { permissionedResolverAbi } from "./abi.ts";
import {
  dataSetter,
  dnsEncode,
  encodeAgentContext,
  keyResource,
  paymentPreferenceFor,
  RESOLVER_ROLES,
  textSetter,
} from "./encoding.ts";

/** What the router knows about a seller when it lists it. */
export type SellerListing = Pick<
  Seller,
  "name" | "endpoint" | "method" | "price" | "asset" | "payTo" | "category"
> & { repo?: string | undefined };

export type RouterOnlyKey = (typeof ROUTER_ONLY_TEXT)[number];
export type SellerTextKey = (typeof SELLER_EDITABLE_TEXT)[number];

export const isRouterOnlyKey = (key: string): key is RouterOnlyKey =>
  (ROUTER_ONLY_TEXT as readonly string[]).includes(key);

/** Text records written when a seller is listed. Reliability starts at zero. */
export function sellerTextRecords(s: SellerListing): [key: string, value: string][] {
  return [
    [ENS_TEXT.agentEndpointX402, s.endpoint],
    [ENS_TEXT.agentContext, encodeAgentContext({ name: s.name, method: s.method, repo: s.repo })],
    [ENS_TEXT.category, s.category],
    [ENS_TEXT.price, s.price],
    [ENS_TEXT.hederaAccount, s.payTo],
    [ENS_TEXT.probes, "0"],
    [ENS_TEXT.success, "0"],
    [ENS_TEXT.lastOk, ""],
  ];
}

export function sellerDataRecords(s: SellerListing): [key: string, value: Hex][] {
  return [[ENS_DATA.paymentPreference, paymentPreferenceFor(s.asset)]];
}

/** Resolver setter calls (for initialize or multicall) that write all of a seller's records. */
export function sellerRecordCalls(name: string, s: SellerListing): Hex[] {
  const dns = dnsEncode(name);
  return [
    ...sellerTextRecords(s).map(([key, value]) =>
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, key, value] }),
    ),
    ...sellerDataRecords(s).map(([key, value]) =>
      encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [dns, key, value] }),
    ),
  ];
}

export type KeyGrant = { kind: "text" | "data"; key: string; resource: bigint; role: bigint };

/**
 * Key-scoped grants a seller receives on its own resolver: the seller-editable text keys and the
 * ENSIP-28/31 data keys. Never the router-only reliability keys, never root roles.
 */
export function sellerKeyGrants(sellerEvm: Address): KeyGrant[] {
  const text = SELLER_EDITABLE_TEXT.map((key) => ({
    kind: "text" as const,
    key,
    resource: keyResource(key),
    role: RESOLVER_ROLES.SET_TEXT,
  }));
  const data = [
    ENS_DATA.accountsHedera,
    ENS_DATA.accountsHederaProof(sellerEvm),
    ENS_DATA.paymentPreference,
  ].map((key) => ({ kind: "data" as const, key, resource: keyResource(key), role: RESOLVER_ROLES.SET_DATA }));
  const grants = [...text, ...data];
  for (const g of grants) {
    if (isRouterOnlyKey(g.key)) throw new Error(`refusing to grant router-only key ${g.key}`);
  }
  return grants;
}

/** grantSetterRoles calls for a resolver multicall. */
export function sellerGrantCalls(name: string, sellerEvm: Address): Hex[] {
  const account = getAddress(sellerEvm);
  return sellerKeyGrants(account).map((g) =>
    encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "grantSetterRoles",
      args: [g.kind === "text" ? textSetter(name, g.key) : dataSetter(name, g.key), account],
    }),
  );
}
