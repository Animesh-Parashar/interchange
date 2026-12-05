// Router-side writes: seller subnames, per-seller resolvers, role grants, reliability records.
import {
  encodeFunctionData,
  getAddress,
  type Abi,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { ENS_TEXT } from "@ix/shared";
import { permissionedResolverAbi, userRegistryAbi, verifiableFactoryAbi } from "./abi.ts";
import { claimRecordCalls } from "./claim.ts";
import type { EnsReader, EnsWriter } from "./client.ts";
import { ALL_ROLES, assertLabel, dnsEncode, labelId, resolverSalt, splitName } from "./encoding.ts";
import {
  isRouterOnlyKey,
  sellerGrantCalls,
  sellerKeyGrants,
  sellerRecordCalls,
  type RouterOnlyKey,
  type SellerListing,
} from "./records.ts";

export const STATUS = { AVAILABLE: 0, RESERVED: 1, REGISTERED: 2 } as const;

type WriteRequest = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };

/** Simulate (so reverts surface with decoded errors), send, and wait for a successful receipt. */
export async function send(w: EnsWriter, req: WriteRequest): Promise<Hash> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { request } = await w.publicClient.simulateContract({ ...(req as any), account: w.account });
  const hash = await w.walletClient.writeContract(request);
  const receipt = await w.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`tx reverted: ${hash}`);
  return hash;
}

/** The registry that holds `<label>.<parent>`: the subregistry set on the parent in the .eth registry. */
export async function getUserRegistry(r: EnsReader, parentName = r.parentName): Promise<Address> {
  const { label, parent } = splitName(parentName);
  if (parent !== "eth") throw new Error(`parent must be a .eth 2LD: ${parentName}`);
  const reg = await r.publicClient.readContract({
    address: r.addresses.ethRegistry,
    abi: userRegistryAbi,
    functionName: "getSubregistry",
    args: [label],
  });
  if (reg === zeroAddress) throw new Error(`${parentName} has no subregistry (unregistered or expired)`);
  return reg;
}

/** Deploy a VerifiableFactory proxy at a deterministic address, or reuse it if it already exists. */
export async function deployProxy(
  w: EnsWriter,
  implementation: Address,
  salt: bigint,
  initData: Hex,
): Promise<{ address: Address; hash: Hash | null }> {
  const address = await predictProxy(w, w.account.address, salt);
  const code = await w.publicClient.getCode({ address });
  if (code && code !== "0x") return { address, hash: null };
  const hash = await send(w, {
    address: w.addresses.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: "deployProxy",
    args: [implementation, salt, initData],
  });
  return { address, hash };
}

export function predictProxy(r: EnsReader, deployer: Address, salt: bigint): Promise<Address> {
  return r.publicClient.readContract({
    address: r.addresses.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: "predictProxyAddress",
    args: [deployer, salt],
  });
}

/** Initializer for a PermissionedResolver where `admin` holds every role and `calls` set the first records. */
export function resolverInitData(admin: Address, calls: Hex[]): Hex {
  return encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "initialize",
    args: [[{ account: admin, roleBitmap: ALL_ROLES }], calls],
  });
}

/** First resolver salt nonce for `name` that has no deployed proxy yet. */
async function freshResolverSalt(w: EnsWriter, name: string): Promise<bigint> {
  for (let n = 0n; n < 64n; n++) {
    const salt = resolverSalt(name, n);
    const addr = await predictProxy(w, w.account.address, salt);
    const code = await w.publicClient.getCode({ address: addr });
    if (!code || code === "0x") return salt;
  }
  throw new Error(`no free resolver salt for ${name}`);
}

export type SubnameState = {
  name: string;
  registry: Address;
  status: number;
  expiry: bigint;
  owner: Address;
  resolver: Address;
};

/** Registry view of `<label>.<parent>`; `resolver` is zero unless the name is live. */
export async function getSubnameState(r: EnsReader, label: string, parentName = r.parentName): Promise<SubnameState> {
  const registry = await getUserRegistry(r, parentName);
  const [state, resolver] = await Promise.all([
    r.publicClient.readContract({ address: registry, abi: userRegistryAbi, functionName: "getState", args: [labelId(label)] }),
    r.publicClient.readContract({ address: registry, abi: userRegistryAbi, functionName: "getResolver", args: [label] }),
  ]);
  return {
    name: `${label}.${parentName}`,
    registry,
    status: state.status,
    expiry: state.expiry,
    owner: state.latestOwner,
    resolver,
  };
}

const isLive = (s: SubnameState) =>
  s.status === STATUS.REGISTERED && s.expiry > BigInt(Math.floor(Date.now() / 1000)) && s.resolver !== zeroAddress;

async function liveResolver(w: EnsReader, label: string): Promise<{ name: string; resolver: Address }> {
  const s = await getSubnameState(w, label);
  if (!isLive(s)) throw new Error(`${s.name} is not registered with a resolver`);
  return { name: s.name, resolver: s.resolver };
}

export type CreatedSubname = {
  name: string;
  registry: Address;
  resolver: Address;
  existed: boolean;
  txs: { deployResolver?: Hash; register?: Hash };
};

/**
 * List a seller: deploy its own PermissionedResolver (router holds every role) with all records
 * set in the initializer, then register `<label>.<parent>` in the parent's user registry.
 * The router stays owner and the seller gets no registry roles, so it can never repoint its resolver.
 */
export async function createSellerSubname(w: EnsWriter, label: string, seller: SellerListing): Promise<CreatedSubname> {
  assertLabel(label);
  const current = await getSubnameState(w, label);
  if (isLive(current)) {
    return { name: current.name, registry: current.registry, resolver: current.resolver, existed: true, txs: {} };
  }
  const name = current.name;
  const salt = await freshResolverSalt(w, name);
  const deployed = await deployProxy(
    w,
    w.addresses.permissionedResolverImpl,
    salt,
    resolverInitData(w.account.address, sellerRecordCalls(name, seller)),
  );
  const parentExpiry = await w.publicClient.readContract({
    address: w.addresses.ethRegistry,
    abi: userRegistryAbi,
    functionName: "getExpiry",
    args: [labelId(splitName(w.parentName).label)],
  });
  const register = await send(w, {
    address: current.registry,
    abi: userRegistryAbi,
    functionName: "register",
    args: [label, w.account.address, zeroAddress, deployed.address, 0n, parentExpiry],
  });
  return {
    name,
    registry: current.registry,
    resolver: deployed.address,
    existed: false,
    txs: { ...(deployed.hash ? { deployResolver: deployed.hash } : {}), register },
  };
}

/**
 * Let a seller edit its own listing: ROLE_SET_TEXT on each seller-editable text key and
 * ROLE_SET_DATA on accounts[296], accounts[296][<addr>] and payment-preference, in one multicall.
 */
export async function grantSellerRoles(w: EnsWriter, label: string, sellerEvm: Address): Promise<Hash> {
  const { name, resolver } = await liveResolver(w, label);
  return send(w, {
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "multicall",
    args: [sellerGrantCalls(name, sellerEvm)],
  });
}

/**
 * Publish a seller's ENSIP-28 owned account (accounts[296]) and its signed consent
 * (accounts[296][<addr>]) on its subname, in one router multicall.
 */
export async function writeClaimRecords(
  w: EnsWriter,
  label: string,
  account: Address,
  expiresAt: bigint,
  signature: Hex,
): Promise<Hash> {
  const { name, resolver } = await liveResolver(w, label);
  return send(w, {
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "multicall",
    args: [claimRecordCalls(name, getAddress(account), expiresAt, signature)],
  });
}

/** Whether `account` already holds every key-scoped grant a seller receives. */
export async function hasSellerRoles(r: EnsReader, resolver: Address, account: Address): Promise<boolean> {
  const held = await Promise.all(
    sellerKeyGrants(getAddress(account)).map((g) =>
      r.publicClient.readContract({
        address: resolver,
        abi: permissionedResolverAbi,
        functionName: "hasRoles",
        args: [g.resource, g.role, account],
      }),
    ),
  );
  return held.every(Boolean);
}

/** Write one router-only reliability record (ix.probes, ix.success, ix.last-ok). */
export async function setRouterRecord(w: EnsWriter, label: string, key: RouterOnlyKey, value: string): Promise<Hash> {
  return setRouterRecords(w, label, { [key]: value });
}

/** Write several router-only records in one transaction. */
export async function setRouterRecords(
  w: EnsWriter,
  label: string,
  records: Partial<Record<RouterOnlyKey, string>>,
): Promise<Hash> {
  const entries = Object.entries(records).filter((e): e is [RouterOnlyKey, string] => e[1] !== undefined);
  if (entries.length === 0) throw new Error("no records");
  for (const [k] of entries) if (!isRouterOnlyKey(k)) throw new Error(`not a router record: ${k}`);
  const { name, resolver } = await liveResolver(w, label);
  const dns = dnsEncode(name);
  const calls = entries.map(([key, value]) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, key, value] }),
  );
  return send(w, { address: resolver, abi: permissionedResolverAbi, functionName: "multicall", args: [calls] });
}

/** Reliability snapshot in record form. */
export const reliabilityRecords = (r: { probes: number; success: number; lastOk: string | null }) => ({
  [ENS_TEXT.probes]: String(r.probes),
  [ENS_TEXT.success]: String(r.success),
  [ENS_TEXT.lastOk]: r.lastOk ?? "",
});

/** Remove a seller from the subtree. Its name stops resolving at once; a later re-listing gets a fresh resolver. */
export async function pruneSeller(w: EnsWriter, label: string): Promise<Hash> {
  const s = await getSubnameState(w, label);
  if (s.status !== STATUS.REGISTERED) throw new Error(`${s.name} is not registered`);
  return send(w, { address: s.registry, abi: userRegistryAbi, functionName: "unregister", args: [labelId(label)] });
}
