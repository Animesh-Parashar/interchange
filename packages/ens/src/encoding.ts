// Pure encoding helpers for ENSv2 names, EAC roles and record values. No network access.
import {
  bytesToHex,
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBytes,
  keccak256,
  namehash,
  numberToHex,
  pad,
  size,
  sliceHex,
  stringToBytes,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { permissionedResolverAbi } from "./abi.ts";

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** DNS wire format (RFC 1035) used by ENSv2 resolvers and the Universal Resolver. */
export function dnsEncode(name: string): Hex {
  const labels = name.split(".").filter((l) => l.length > 0);
  const parts: Uint8Array[] = [];
  for (const label of labels) {
    const bytes = stringToBytes(label);
    if (bytes.length > 255) throw new Error(`label too long: ${label}`);
    parts.push(new Uint8Array([bytes.length]), bytes);
  }
  parts.push(new Uint8Array([0]));
  return bytesToHex(concat(parts));
}

/** "a.b.eth" -> { label: "a", parent: "b.eth" } */
export function splitName(name: string): { label: string; parent: string } {
  const i = name.indexOf(".");
  if (i <= 0) throw new Error(`not a subname: ${name}`);
  return { label: name.slice(0, i), parent: name.slice(i + 1) };
}

/** Labels for seller subnames: lowercase a-z, 0-9 and hyphens. */
export function assertLabel(label: string): void {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
    throw new Error(`invalid label: ${label}`);
  }
}

// ---------------------------------------------------------------------------
// Enhanced Access Control
// ---------------------------------------------------------------------------

/** PermissionedResolver roles (one nybble each; admin role is `role << 128`). */
export const RESOLVER_ROLES = {
  SET_ADDRESS: 1n << 0n,
  SET_TEXT: 1n << 4n,
  SET_CONTENTHASH: 1n << 8n,
  SET_ABI: 1n << 12n,
  SET_INTERFACE: 1n << 16n,
  SET_NAME: 1n << 20n,
  SET_DATA: 1n << 24n,
  LINK: 1n << 28n,
  CAN_NAME: 1n << 120n,
  UPGRADE: 1n << 124n,
} as const;

/** PermissionedRegistry roles. */
export const REGISTRY_ROLES = {
  REGISTRAR: 1n << 0n,
  REGISTER_RESERVED: 1n << 4n,
  SET_PARENT: 1n << 8n,
  UNREGISTER: 1n << 12n,
  RENEW: 1n << 16n,
  SET_SUBREGISTRY: 1n << 20n,
  SET_RESOLVER: 1n << 24n,
  SET_URI: 1n << 36n,
  CAN_NAME: 1n << 120n,
  UPGRADE: 1n << 124n,
} as const;

export const adminRole = (role: bigint): bigint => role << 128n;

/** Every regular and admin role: one bit set in each of the 64 nybbles. */
export const ALL_ROLES: bigint = BigInt("0x" + "1".repeat(64));

/** Resolver resource for a text or data key: uint256(keccak256(bytes(key))). */
export function keyResource(key: string): bigint {
  return BigInt(keccak256(stringToBytes(key)));
}

/** Resolver resource for an address record: uint256(keccak256(abi.encodePacked(coinType))). */
export function coinTypeResource(coinType: bigint): bigint {
  return BigInt(keccak256(pad(numberToHex(coinType), { size: 32 })));
}

/** Registry token resource id for a label (the "anyId" form accepted by registry calls). */
export function labelId(label: string): bigint {
  return BigInt(keccak256(stringToBytes(label)));
}

/** Setter calldata used as the argument to PermissionedResolver.grantSetterRoles. */
export function textSetter(name: string, key: string): Hex {
  return encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "setText",
    args: [dnsEncode(name), key, ""],
  });
}

export function dataSetter(name: string, key: string): Hex {
  return encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "setData",
    args: [dnsEncode(name), key, "0x"],
  });
}

// ---------------------------------------------------------------------------
// Deterministic proxy salts (VerifiableFactory)
// ---------------------------------------------------------------------------

const saltOf = (tag: string, node: Hex, nonce: bigint): bigint =>
  BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
        [keccak256(stringToBytes(tag)), node, nonce],
      ),
    ),
  );

/** Same derivation the ENS CLI uses for a name's user registry. */
export const userRegistrySalt = (parentName: string, nonce = 0n) =>
  saltOf("UserRegistry", namehash(parentName), nonce);

/** One resolver per name; bump the nonce to issue a fresh resolver for a re-created name. */
export const resolverSalt = (name: string, nonce = 0n) =>
  saltOf("InterchangeResolver", namehash(name), nonce);

// ---------------------------------------------------------------------------
// ERC-7930 interoperable addresses and ENSIP-31 payment preferences
// ---------------------------------------------------------------------------

/** Minimal big-endian bytes for a chain reference (8453 -> 0x2105, 296 -> 0x0128). */
function chainRefBytes(chainId: number): Hex {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`bad chainId ${chainId}`);
  let hex = chainId.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  return `0x${hex}`;
}

/**
 * ERC-7930 v1 interoperable address for an eip155 chain.
 * `address` omitted means the chain itself (native asset in ENSIP-31).
 */
export function erc7930(chainId: number, address?: Address): Hex {
  const ref = chainRefBytes(chainId);
  const addr: Hex = address ?? "0x";
  return concat([
    "0x0001", // version
    "0x0000", // chain type eip155
    toHex(size(ref), { size: 1 }),
    ref,
    toHex(size(addr), { size: 1 }),
    addr,
  ]);
}

export type InteropAddress = { chainId: number; address?: Address };

/** Parse concatenated ERC-7930 entries. Throws on any malformed entry (ENSIP-31: ignore the record). */
export function decodeErc7930List(value: Hex): InteropAddress[] {
  const b = hexToBytes(value);
  const out: InteropAddress[] = [];
  let i = 0;
  while (i < b.length) {
    if (i + 5 > b.length) throw new Error("truncated entry");
    const version = (b[i]! << 8) | b[i + 1]!;
    const chainType = (b[i + 2]! << 8) | b[i + 3]!;
    if (version !== 1 || chainType !== 0) throw new Error("unsupported entry");
    const refLen = b[i + 4]!;
    i += 5;
    if (refLen === 0 || i + refLen + 1 > b.length) throw new Error("bad chain reference");
    let chainId = 0;
    for (let k = 0; k < refLen; k++) chainId = chainId * 256 + b[i + k]!;
    i += refLen;
    const addrLen = b[i]!;
    i += 1;
    if (addrLen !== 0 && addrLen !== 20) throw new Error("bad address length");
    if (i + addrLen > b.length) throw new Error("truncated address");
    const entry: InteropAddress = { chainId };
    if (addrLen === 20) entry.address = bytesToHex(b.slice(i, i + 20)) as Address;
    out.push(entry);
    i += addrLen;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hedera assets <-> EVM forms
// ---------------------------------------------------------------------------

export const HEDERA_TESTNET = 296;

/** "0.0.429274" -> 0x0000000000000000000000000000000000068cda (long-zero EVM address). */
export function hederaIdToEvm(id: string): Address {
  const m = /^0\.0\.(\d+)$/.exec(id);
  if (!m) throw new Error(`bad Hedera id ${id}`);
  return pad(numberToHex(BigInt(m[1]!)), { size: 20 });
}

/** Inverse of hederaIdToEvm; null if the address is not in long-zero form. */
export function evmToHederaId(addr: Address): string | null {
  if (!/^0x0{24}[0-9a-fA-F]{16}$/.test(addr)) return null;
  return `0.0.${BigInt(sliceHex(addr, 12)).toString()}`;
}

/** ENSIP-31 value for a seller that is paid in `asset` ("HBAR" or an HTS token id) on Hedera testnet. */
export function paymentPreferenceFor(asset: string, chainId = HEDERA_TESTNET): Hex {
  return asset === "HBAR" ? erc7930(chainId) : erc7930(chainId, hederaIdToEvm(asset));
}

/** First Hedera asset in an ENSIP-31 value, as "HBAR" or a token id. */
export function assetFromPaymentPreference(value: Hex, chainId = HEDERA_TESTNET): string | null {
  let list: InteropAddress[];
  try {
    list = decodeErc7930List(value);
  } catch {
    return null;
  }
  const first = list.find((e) => e.chainId === chainId);
  if (!first) return null;
  return first.address ? evmToHederaId(first.address) : "HBAR";
}

/** ENSIP-28 `accounts[<chainId>]` value: abi.encode(address...). */
export function encodeOwnedAccounts(addresses: Address[]): Hex {
  return addresses.length === 0
    ? "0x"
    : concat(addresses.map((a) => pad(a.toLowerCase() as Address, { size: 32 })));
}

// ---------------------------------------------------------------------------
// agent-context (ENSIP-26) for x402 sellers
// ---------------------------------------------------------------------------

export type SellerContext = { name: string; method: "GET" | "POST"; repo?: string };

export function encodeAgentContext(ctx: SellerContext): string {
  const body: Record<string, string> = {
    name: ctx.name,
    protocol: "x402",
    method: ctx.method,
    network: "hedera:testnet",
  };
  if (ctx.repo) body.repo = ctx.repo;
  return JSON.stringify(body);
}

/** Lenient: agent-context is free-form, so plain text yields just a name. */
export function decodeAgentContext(value: string, fallbackName: string): SellerContext {
  try {
    const j = JSON.parse(value) as Record<string, unknown>;
    if (j && typeof j === "object") {
      return {
        name: typeof j.name === "string" && j.name ? j.name : fallbackName,
        method: j.method === "POST" ? "POST" : "GET",
        ...(typeof j.repo === "string" ? { repo: j.repo } : {}),
      };
    }
  } catch {
    /* plain text */
  }
  return { name: value.trim() ? value.trim().split("\n")[0]!.slice(0, 80) : fallbackName, method: "GET" };
}
