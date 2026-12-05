// Read a seller listing from ENS: registry state first, then records through the Universal Resolver.
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  namehash,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { ENS_DATA, ENS_TEXT, Seller } from "@ix/shared";
import { permissionedResolverAbi, universalResolverAbi, userRegistryAbi } from "./abi.ts";
import type { EnsReader } from "./client.ts";
import { assetFromPaymentPreference, decodeAgentContext, dnsEncode, labelId, splitName } from "./encoding.ts";
import { STATUS } from "./names.ts";

const TEXT_KEYS = [
  ENS_TEXT.agentEndpointX402,
  ENS_TEXT.agentContext,
  ENS_TEXT.category,
  ENS_TEXT.price,
  ENS_TEXT.hederaAccount,
  ENS_TEXT.probes,
  ENS_TEXT.success,
  ENS_TEXT.lastOk,
] as const;
const DATA_KEYS = [ENS_DATA.paymentPreference, ENS_DATA.accountsHedera] as const;

export type SellerRecords = {
  text: Record<(typeof TEXT_KEYS)[number], string>;
  data: Record<(typeof DATA_KEYS)[number], Hex>;
};

export type ResolvedSeller = {
  seller: Seller;
  resolver: Address;
  records: SellerRecords;
};

const multicallAbi = [
  {
    type: "function",
    name: "multicall",
    stateMutability: "nonpayable",
    inputs: [{ name: "calls", type: "bytes[]" }],
    outputs: [{ name: "results", type: "bytes[]" }],
  },
] as const;

const SUBREGISTRY_TTL_MS = 5 * 60_000;
const subregistryCache = new Map<string, { at: number; value: Promise<Address> }>();

/**
 * Registry that holds the subnames of a .eth parent. Cached for a few minutes: if the parent lapses,
 * the Universal Resolver stops resolving its subnames anyway, which resolveSellerUncached also checks.
 */
export function parentSubregistry(r: EnsReader, parentName: string): Promise<Address> {
  const key = `${r.addresses.ethRegistry}:${parentName}`;
  const hit = subregistryCache.get(key);
  if (hit && Date.now() - hit.at < SUBREGISTRY_TTL_MS) return hit.value;
  const { label, parent } = splitName(parentName);
  const value =
    parent === "eth"
      ? r.publicClient.readContract({
          address: r.addresses.ethRegistry,
          abi: userRegistryAbi,
          functionName: "getSubregistry",
          args: [label],
        })
      : Promise.resolve(zeroAddress);
  subregistryCache.set(key, { at: Date.now(), value });
  value.catch(() => subregistryCache.delete(key));
  return value;
}

/** Registry check: the subname exists, is unexpired, and has a resolver. Returns that resolver or null. */
export async function registryResolver(r: EnsReader, ensName: string): Promise<Address | null> {
  const { label, parent } = splitName(ensName);
  const registry = await parentSubregistry(r, parent);
  if (registry === zeroAddress) return null;
  const [state, resolver] = await Promise.all([
    r.publicClient.readContract({ address: registry, abi: userRegistryAbi, functionName: "getState", args: [labelId(label)] }),
    r.publicClient.readContract({ address: registry, abi: userRegistryAbi, functionName: "getResolver", args: [label] }),
  ]);
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (state.status !== STATUS.REGISTERED || state.expiry <= now || resolver === zeroAddress) return null;
  return getAddress(resolver);
}

/** All listing records in one Universal Resolver call (resolve(name, multicall([...]))). */
export async function readSellerRecords(r: EnsReader, ensName: string): Promise<{ resolver: Address; records: SellerRecords }> {
  const node = namehash(ensName);
  const calls: Hex[] = [
    ...TEXT_KEYS.map((key) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "text", args: [node, key] })),
    ...DATA_KEYS.map((key) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "data", args: [node, key] })),
  ];
  const [result, resolver] = await r.publicClient.readContract({
    address: r.addresses.universalResolver,
    abi: universalResolverAbi,
    functionName: "resolve",
    args: [dnsEncode(ensName), encodeFunctionData({ abi: multicallAbi, functionName: "multicall", args: [calls] })],
  });
  const [answers] = decodeAbiParameters([{ type: "bytes[]" }], result);
  const decode = <T>(fn: "text" | "data", raw: Hex | undefined, fallback: T): T => {
    try {
      return decodeFunctionResult({ abi: permissionedResolverAbi, functionName: fn, data: raw ?? "0x" }) as T;
    } catch {
      return fallback; // record unset or call failed
    }
  };
  const text = {} as SellerRecords["text"];
  TEXT_KEYS.forEach((k, i) => (text[k] = decode("text", answers[i], "")));
  const data = {} as SellerRecords["data"];
  DATA_KEYS.forEach((k, i) => (data[k] = decode<Hex>("data", answers[TEXT_KEYS.length + i], "0x")));
  return { resolver: getAddress(resolver), records: { text, data } };
}

/** Data records (ENSIP-24) by key through the Universal Resolver; unset keys come back as 0x. */
export async function readDataRecords(r: EnsReader, ensName: string, keys: string[]): Promise<Hex[]> {
  const node = namehash(ensName);
  const calls = keys.map((key) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "data", args: [node, key] }),
  );
  const [result] = await r.publicClient.readContract({
    address: r.addresses.universalResolver,
    abi: universalResolverAbi,
    functionName: "resolve",
    args: [dnsEncode(ensName), encodeFunctionData({ abi: multicallAbi, functionName: "multicall", args: [calls] })],
  });
  const [answers] = decodeAbiParameters([{ type: "bytes[]" }], result);
  return keys.map((_, i) => {
    try {
      return decodeFunctionResult({ abi: permissionedResolverAbi, functionName: "data", data: answers[i] ?? "0x" });
    } catch {
      return "0x";
    }
  });
}

/** Map records to the shared Seller shape. Returns null if the listing is incomplete or malformed. */
export function recordsToSeller(ensName: string, rec: SellerRecords): Seller | null {
  const t = rec.text;
  const ctx = decodeAgentContext(t[ENS_TEXT.agentContext], ensName);
  const probes = Number.parseInt(t[ENS_TEXT.probes] || "0", 10);
  const success = Number.parseFloat(t[ENS_TEXT.success] || "0");
  const asset = assetFromPaymentPreference(rec.data[ENS_DATA.paymentPreference]) ?? "HBAR";
  const parsed = Seller.safeParse({
    ens: ensName,
    name: ctx.name,
    endpoint: t[ENS_TEXT.agentEndpointX402],
    method: ctx.method,
    price: t[ENS_TEXT.price],
    asset,
    payTo: t[ENS_TEXT.hederaAccount],
    category: t[ENS_TEXT.category],
    reliability: {
      probes: Number.isFinite(probes) ? probes : 0,
      success: Number.isFinite(success) ? success : 0,
      lastOk: t[ENS_TEXT.lastOk] || null,
      consecutiveFails: 0,
    },
    status: probes > 0 ? "live" : "unverified",
    ...(ctx.repo ? { repo: ctx.repo } : {}),
    own: false,
  });
  if (!parsed.success || !/^\d+$/.test(parsed.data.price) || !/^0\.0\.\d+$/.test(parsed.data.payTo)) return null;
  return parsed.data;
}

/** Resolve without caching. Null when the name is not live in the registry or its listing is malformed. */
export async function resolveSellerUncached(r: EnsReader, ensName: string): Promise<ResolvedSeller | null> {
  const name = ensName.toLowerCase();
  // Issued together so the client batches them into one multicall round trip.
  const [reg, ur] = await Promise.allSettled([registryResolver(r, name), readSellerRecords(r, name)]);
  if (reg.status === "rejected") throw reg.reason;
  if (!reg.value) return null; // not registered, expired, or no resolver: ignore whatever the resolver still stores
  if (ur.status === "rejected") {
    if (isResolutionError(ur.reason)) return null;
    throw ur.reason;
  }
  const { resolver, records } = ur.value;
  if (resolver !== reg.value) return null; // registry and UR disagree: do not trust records
  const seller = recordsToSeller(name, records);
  return seller ? { seller, resolver, records } : null;
}

/** UR reverts meaning "this name does not resolve" (as opposed to RPC failures). */
function isResolutionError(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  const revert = e.walk((x) => x instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError;
}

export type SellerResolver = {
  /** Seller listing for `ensName`, or null if it is not live on ENS. */
  resolveSeller(ensName: string): Promise<Seller | null>;
  /** Same, with the resolver address and raw records. */
  resolveDetailed(ensName: string): Promise<ResolvedSeller | null>;
  invalidate(ensName?: string): void;
  readonly ttlMs: number;
};

/**
 * Cached resolver for the request path. `ttlMs` defaults to ENS_CACHE_TTL_MS or 30s;
 * set it low (or 0) to show a record change taking effect on the next request.
 */
export function createSellerResolver(
  r: EnsReader,
  opts: { ttlMs?: number; load?: (ensName: string) => Promise<ResolvedSeller | null> } = {},
): SellerResolver {
  const load = opts.load ?? ((name: string) => resolveSellerUncached(r, name));
  const envTtl = Number.parseInt(process.env.ENS_CACHE_TTL_MS ?? "", 10);
  const ttlMs = opts.ttlMs ?? (Number.isFinite(envTtl) ? envTtl : 30_000);
  const cache = new Map<string, { at: number; value: Promise<ResolvedSeller | null> }>();
  const resolveDetailed = (ensName: string): Promise<ResolvedSeller | null> => {
    const key = ensName.toLowerCase();
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = load(key).catch(async (err) => {
      // RPC trouble: keep serving the last good answer rather than failing the request.
      if (hit) {
        cache.set(key, hit);
        return hit.value;
      }
      cache.delete(key);
      throw err;
    });
    cache.set(key, { at: Date.now(), value });
    return value;
  };
  return {
    ttlMs,
    resolveDetailed,
    resolveSeller: async (ensName) => (await resolveDetailed(ensName))?.seller ?? null,
    invalidate(ensName) {
      if (ensName) cache.delete(ensName.toLowerCase());
      else cache.clear();
    },
  };
}
