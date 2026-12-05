// Seller claim: an ENSIP-28 owned-account consent signed with the seller's Hedera ECDSA key.
// The consent names the subname (node) and the seller's key-derived EVM alias on Hedera (chain 296);
// the EIP-712 domain chainId is Sepolia, where the name's records live.
import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  isAddress,
  isAddressEqual,
  namehash,
  recoverPublicKey,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount, publicKeyToAddress } from "viem/accounts";
import { ENS_DATA, ENSIP28_DOMAIN_CHAIN_ID, HEDERA_TESTNET_CHAIN_ID } from "@ix/shared";
import { permissionedResolverAbi } from "./abi.ts";
import { dnsEncode, encodeOwnedAccounts, evmToHederaId } from "./encoding.ts";

export const CONSENT_DOMAIN = {
  name: "ENS Name Owned Accounts",
  version: "1",
  chainId: ENSIP28_DOMAIN_CHAIN_ID,
} as const;

export const CONSENT_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

/** ENSIP-28: a proof is valid for at most two years. */
export const MAX_CONSENT_SECONDS = 2 * 365 * 24 * 3600;
export const DEFAULT_CONSENT_SECONDS = 365 * 24 * 3600;

export type ConsentInput = { ensName: string; account: Address; expiresAt: bigint };

/** Checksummed address, or null if `s` is not a 20-byte hex address. */
export const normalizeAddress = (s: string): Address | null => (isAddress(s, { strict: false }) ? getAddress(s) : null);

/** True for the long-zero EVM form of a Hedera account id (0x000...0<num>), which no key can sign for. */
export const isLongZeroAddress = (s: string): boolean => /^0x0{24}[0-9a-fA-F]{16}$/.test(s);

/** Typed data for viem's signTypedData / recoverTypedDataAddress. */
export function consentTypedData(c: ConsentInput) {
  return {
    domain: CONSENT_DOMAIN,
    types: CONSENT_TYPES,
    primaryType: "Consent" as const,
    message: {
      node: namehash(c.ensName.toLowerCase()),
      accountChainId: BigInt(HEDERA_TESTNET_CHAIN_ID),
      account: getAddress(c.account),
      expiresAt: c.expiresAt,
    },
  };
}

/** The same typed data as plain JSON, ready for eth_signTypedData_v4 in any wallet. */
export function consentTypedDataJson(c: ConsentInput) {
  const td = consentTypedData(c);
  return {
    domain: td.domain,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
      ],
      ...td.types,
    },
    primaryType: td.primaryType,
    message: {
      node: td.message.node,
      accountChainId: td.message.accountChainId.toString(),
      account: td.message.account,
      expiresAt: td.message.expiresAt.toString(),
    },
  };
}

export const consentDigest = (c: ConsentInput): Hex => hashTypedData(consentTypedData(c));

/** 0x04-prefixed uncompressed public key -> 33-byte compressed form (as Hedera reports ECDSA keys). */
export function compressPublicKey(uncompressed: Hex): Hex {
  const hex = uncompressed.slice(2).toLowerCase();
  if (hex.length !== 130 || !hex.startsWith("04")) throw new Error("expected an uncompressed public key");
  const x = hex.slice(2, 66);
  const yOdd = BigInt("0x" + hex.slice(66)) & 1n;
  return `0x${yOdd ? "03" : "02"}${x}`;
}

export type RecoveredSigner = { address: Address; publicKey: Hex; compressedKey: Hex };

/** Key that signed the consent, or null if the signature is malformed. */
export async function recoverConsentSigner(c: ConsentInput, signature: Hex): Promise<RecoveredSigner | null> {
  try {
    const publicKey = await recoverPublicKey({ hash: consentDigest(c), signature });
    return { address: publicKeyToAddress(publicKey), publicKey, compressedKey: compressPublicKey(publicKey) };
  } catch {
    return null;
  }
}

/** ecrecover check (Hedera ECDSA accounts have no code, so ERC-1271 never applies). */
export async function verifyConsent(c: ConsentInput, signature: Hex): Promise<boolean> {
  const signer = await recoverConsentSigner(c, signature);
  return !!signer && isAddressEqual(signer.address, c.account);
}

/**
 * A Hedera ECDSA secp256k1 private key as 0x-hex. Accepts 0x-hex, bare hex, or the DER form
 * the Hedera portal and SDK print (302e0201010420<key>a00706052b8104000a or 3030...0420<key>).
 */
export function parseEcdsaPrivateKey(input: string): Hex {
  const s = input.trim().replace(/^0x/i, "").toLowerCase();
  if (/^[0-9a-f]{64}$/.test(s)) return `0x${s}`;
  const sec1 = /^302e0201010420([0-9a-f]{64})a00706052b8104000a$/.exec(s);
  if (sec1) return `0x${sec1[1]}`;
  const pkcs8 = /^3030020100300706052b8104000a04220420([0-9a-f]{64})$/.exec(s);
  if (pkcs8) return `0x${pkcs8[1]}`;
  throw new Error("expected a 32-byte ECDSA secp256k1 private key (hex or DER)");
}

/** A seller's signing key: its EVM alias, its compressed public key (as on Hedera) and a consent signer. */
export function consentKey(privateKey: Hex) {
  const acct = privateKeyToAccount(privateKey);
  return {
    account: acct,
    address: acct.address,
    compressedKey: compressPublicKey(acct.publicKey),
    sign: (c: ConsentInput): Promise<Hex> => acct.signTypedData(consentTypedData(c)),
  };
}

/** `accounts[296][<addr>]` value: abi.encode(uint256 expiresAt, bytes signature). */
export const encodeConsentProof = (expiresAt: bigint, signature: Hex): Hex =>
  encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [expiresAt, signature]);

export function decodeConsentProof(value: Hex): { expiresAt: bigint; signature: Hex } | null {
  if (!value || value === "0x") return null;
  try {
    const [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], value);
    return { expiresAt, signature };
  } catch {
    return null;
  }
}

/** First address in an `accounts[296]` value, or null. */
export function decodeOwnedAccounts(value: Hex): Address[] {
  if (!value || value === "0x" || (value.length - 2) % 64 !== 0) return [];
  const out: Address[] = [];
  for (let i = 2; i < value.length; i += 64) out.push(getAddress(`0x${value.slice(i + 24, i + 64)}`));
  return out;
}

/** Resolver calls (router multicall) that publish the owned account and its signed consent. */
export function claimRecordCalls(ensName: string, account: Address, expiresAt: bigint, signature: Hex): Hex[] {
  const dns = dnsEncode(ensName);
  return [
    encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "setData",
      args: [dns, ENS_DATA.accountsHedera, encodeOwnedAccounts([account])],
    }),
    encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "setData",
      args: [dns, ENS_DATA.accountsHederaProof(account), encodeConsentProof(expiresAt, signature)],
    }),
  ];
}

// ---------------------------------------------------------------------------
// Validation (network access is injected so it can be tested offline)
// ---------------------------------------------------------------------------

export type ClaimRequest = {
  ens: string;
  hederaAccount: string;
  evmAddress: Address;
  signature: Hex;
  expiresAt: bigint;
};

/** Mirror-node view of a Hedera account. */
export type MirrorAccount = {
  account: string;
  evmAddress: string | null;
  keyType: string | null;
  /** Compressed secp256k1 key as hex, without 0x. */
  key: string | null;
  deleted: boolean;
};

/** What the subname says on ENS right now. */
export type ClaimListing = {
  hederaAccount: string;
  ownedAccounts: Address[];
};

export type ExistingClaim = { expiresAt: bigint; signature: Hex } | null;

export type ClaimChecks = {
  nowSec: () => number;
  /** Live listing (registry checked) or null if the name is not registered with a resolver. */
  listing: (ensName: string) => Promise<ClaimListing | null>;
  mirrorAccount: (id: string) => Promise<MirrorAccount | null>;
};

export type ClaimFailure = { ok: false; status: 400 | 403 | 404 | 422; error: string };
export type ClaimValid = { ok: true; listing: ClaimListing; signer: RecoveredSigner };

const fail = (status: ClaimFailure["status"], error: string): ClaimFailure => ({ ok: false, status, error });

/**
 * Every check a claim must pass before the router writes anything:
 * consent shape and expiry, signature, live subname, payTo match, and the mirror node's
 * key-derived EVM alias for the account under its current ECDSA key.
 */
export async function validateClaim(req: ClaimRequest, checks: ClaimChecks): Promise<ClaimFailure | ClaimValid> {
  const now = BigInt(Math.floor(checks.nowSec()));
  if (!/^0\.0\.\d+$/.test(req.hederaAccount)) return fail(400, "hederaAccount must look like 0.0.1234");
  if (!isAddress(req.evmAddress, { strict: false })) return fail(400, "evmAddress is not an address");
  if (evmToHederaId(req.evmAddress)) {
    return fail(422, "evmAddress is a long-zero account address; use the key-derived EVM alias of an ECDSA account");
  }
  if (req.expiresAt <= now) return fail(422, "consent has expired");
  if (req.expiresAt > now + BigInt(MAX_CONSENT_SECONDS)) return fail(422, "expiresAt is more than two years ahead");

  const consent = { ensName: req.ens, account: req.evmAddress, expiresAt: req.expiresAt };
  const signer = await recoverConsentSigner(consent, req.signature);
  if (!signer || !isAddressEqual(signer.address, req.evmAddress)) {
    return fail(403, "signature does not recover to evmAddress for this name, chain 296 and expiresAt");
  }

  const listing = await checks.listing(req.ens);
  if (!listing) return fail(404, `${req.ens} is not a live seller subname`);
  if (listing.hederaAccount !== req.hederaAccount) {
    return fail(403, `${req.hederaAccount} is not the payTo (ix.hedera-account) of ${req.ens}`);
  }

  const acct = await checks.mirrorAccount(req.hederaAccount);
  if (!acct || acct.deleted) return fail(404, `${req.hederaAccount} not found on the Hedera mirror node`);
  if (acct.keyType !== "ECDSA_SECP256K1" || !acct.key) {
    return fail(422, `${req.hederaAccount} does not have a single ECDSA secp256k1 key`);
  }
  if (!acct.evmAddress || evmToHederaId(acct.evmAddress as Address)) {
    return fail(422, `${req.hederaAccount} has no key-derived EVM alias (only the long-zero address)`);
  }
  if (!isAddressEqual(acct.evmAddress as Address, req.evmAddress)) {
    return fail(403, `the EVM alias of ${req.hederaAccount} is not evmAddress`);
  }
  if (`0x${acct.key.toLowerCase().replace(/^0x/, "")}` !== signer.compressedKey) {
    return fail(403, `the consent was not signed with the current key of ${req.hederaAccount}; re-sign after a key rotation`);
  }
  return { ok: true, listing, signer };
}

/** A re-claim rewrites the proof only if it extends the stored expiry by more than this. */
export const RENEW_AFTER_SECONDS = 30 * 24 * 3600;

/**
 * True when the name already lists this account with a valid stored proof that the new consent
 * would not meaningfully extend, so a re-claim by the same key returns the existing state.
 */
export async function existingClaimCovers(
  req: ClaimRequest,
  listing: ClaimListing,
  existing: ExistingClaim,
  nowSec: number,
): Promise<boolean> {
  if (!existing || existing.expiresAt <= BigInt(Math.floor(nowSec))) return false;
  if (!listing.ownedAccounts.some((a) => isAddressEqual(a, req.evmAddress))) return false;
  if (existing.expiresAt + BigInt(RENEW_AFTER_SECONDS) < req.expiresAt) return false;
  return verifyConsent({ ensName: req.ens, account: req.evmAddress, expiresAt: existing.expiresAt }, existing.signature);
}

/** Parse a mirror-node /api/v1/accounts/<id> body. */
export function parseMirrorAccount(body: unknown): MirrorAccount | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const key = (b.key ?? null) as { _type?: string; key?: string } | null;
  if (typeof b.account !== "string") return null;
  return {
    account: b.account,
    evmAddress: typeof b.evm_address === "string" ? b.evm_address : null,
    keyType: key?._type ?? null,
    key: key?.key ?? null,
    deleted: b.deleted === true,
  };
}

/** Fetch an account from the mirror node. */
export async function fetchMirrorAccount(id: string, mirrorUrl: string): Promise<MirrorAccount | null> {
  const res = await fetch(`${mirrorUrl.replace(/\/$/, "")}/api/v1/accounts/${encodeURIComponent(id)}?transactions=false`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`mirror node ${res.status}`);
  return parseMirrorAccount(await res.json());
}
