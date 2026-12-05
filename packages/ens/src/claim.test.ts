import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, domainSeparator, keccak256, namehash, stringToBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ENS_DATA } from "@ix/shared";
import { permissionedResolverAbi } from "./abi.ts";
import {
  claimRecordCalls,
  compressPublicKey,
  consentTypedData,
  consentTypedDataJson,
  decodeConsentProof,
  decodeOwnedAccounts,
  encodeConsentProof,
  existingClaimCovers,
  parseEcdsaPrivateKey,
  parseMirrorAccount,
  recoverConsentSigner,
  RENEW_AFTER_SECONDS,
  validateClaim,
  verifyConsent,
  type ClaimChecks,
  type ClaimRequest,
  type MirrorAccount,
} from "./claim.ts";
import { encodeOwnedAccounts } from "./encoding.ts";

const NAME = "claim-demo.interchange.eth";
const NOW = 1_800_000_000;
const seller = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());

async function signedRequest(over: Partial<ClaimRequest> = {}, signer = seller): Promise<ClaimRequest> {
  const expiresAt = over.expiresAt ?? BigInt(NOW + 86_400 * 30);
  const ens = over.ens ?? NAME;
  const account = over.evmAddress ?? seller.address;
  const signature = await signer.signTypedData(consentTypedData({ ensName: ens, account, expiresAt }));
  return { ens, hederaAccount: "0.0.7001", evmAddress: account, signature, expiresAt, ...over };
}

const mirrorFor = (pubKey: Hex, evm: string): MirrorAccount => ({
  account: "0.0.7001",
  evmAddress: evm.toLowerCase(),
  keyType: "ECDSA_SECP256K1",
  key: compressPublicKey(pubKey).slice(2),
  deleted: false,
});

const checks = (over: Partial<ClaimChecks> = {}): ClaimChecks => ({
  nowSec: () => NOW,
  listing: async () => ({ hederaAccount: "0.0.7001", ownedAccounts: [] }),
  mirrorAccount: async () => mirrorFor(seller.publicKey, seller.address),
  ...over,
});

test("consent typed data: Sepolia domain, accountChainId 296, the name's node", () => {
  const td = consentTypedData({ ensName: NAME, account: seller.address, expiresAt: 123n });
  assert.deepEqual(td.domain, { name: "ENS Name Owned Accounts", version: "1", chainId: 11155111 });
  assert.equal(td.message.node, namehash(NAME));
  assert.equal(td.message.accountChainId, 296n);
  assert.equal(td.message.expiresAt, 123n);
  // ENSIP-28 Consent typehash and the Sepolia domain separator.
  assert.equal(
    keccak256(stringToBytes("Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)")),
    "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d",
  );
  assert.equal(
    domainSeparator({ domain: td.domain }),
    "0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6",
  );
});

test("JSON typed data is wallet-ready and signs to the same digest", async () => {
  const json = consentTypedDataJson({ ensName: NAME, account: seller.address, expiresAt: 999n });
  assert.equal(json.message.accountChainId, "296");
  assert.equal(json.message.expiresAt, "999");
  assert.ok(json.types.EIP712Domain.length === 3);
  const roundTrip = JSON.parse(JSON.stringify(json));
  const sig = await seller.signTypedData(roundTrip);
  assert.ok(await verifyConsent({ ensName: NAME, account: seller.address, expiresAt: 999n }, sig));
});

test("signature verification: right key, wrong key, wrong name, wrong expiry", async () => {
  const c = { ensName: NAME, account: seller.address, expiresAt: 5000n };
  const sig = await seller.signTypedData(consentTypedData(c));
  assert.ok(await verifyConsent(c, sig));
  const signer = await recoverConsentSigner(c, sig);
  assert.equal(signer?.compressedKey, compressPublicKey(seller.publicKey));
  assert.equal(await verifyConsent({ ...c, account: stranger.address }, sig), false);
  assert.equal(await verifyConsent({ ...c, ensName: "other.interchange.eth" }, sig), false);
  assert.equal(await verifyConsent({ ...c, expiresAt: 5001n }, sig), false);
  const strangerSig = await stranger.signTypedData(consentTypedData(c));
  assert.equal(await verifyConsent(c, strangerSig), false);
  assert.equal(await verifyConsent(c, "0x1234"), false);
});

test("claim records: accounts[296] and the proof record", async () => {
  const sig = await seller.signTypedData(consentTypedData({ ensName: NAME, account: seller.address, expiresAt: 77n }));
  const [acc, proof] = claimRecordCalls(NAME, seller.address, 77n, sig).map((d) =>
    decodeFunctionData({ abi: permissionedResolverAbi, data: d }),
  );
  assert.equal(acc!.functionName, "setData");
  assert.equal(acc!.args[1], ENS_DATA.accountsHedera);
  assert.deepEqual(decodeOwnedAccounts(acc!.args[2] as Hex), [seller.address]);
  assert.equal(proof!.args[1], `accounts[296][${seller.address.toLowerCase()}]`);
  assert.deepEqual(decodeConsentProof(proof!.args[2] as Hex), { expiresAt: 77n, signature: sig });
  assert.equal(decodeConsentProof("0x"), null);
});

test("validateClaim accepts the payTo owner's own consent", async () => {
  const r = await validateClaim(await signedRequest(), checks());
  assert.ok(r.ok, JSON.stringify(r));
});

test("validateClaim rejects a stranger whose account is not the payTo", async () => {
  const req = await signedRequest({ hederaAccount: "0.0.9999", evmAddress: stranger.address }, stranger);
  const r = await validateClaim(req, checks());
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 403);
  assert.match(!r.ok ? r.error : "", /not the payTo/);
});

test("validateClaim rejects expired and too-distant consents", async () => {
  const expired = await validateClaim(await signedRequest({ expiresAt: BigInt(NOW - 1) }), checks());
  assert.equal(!expired.ok && expired.status, 422);
  assert.match(!expired.ok ? expired.error : "", /expired/);
  const far = await validateClaim(await signedRequest({ expiresAt: BigInt(NOW + 3 * 365 * 86_400) }), checks());
  assert.equal(!far.ok && far.status, 422);
});

test("validateClaim rejects long-zero addresses and accounts without an alias", async () => {
  const longZero = "0x0000000000000000000000000000000000001b59" as Address;
  const r1 = await validateClaim(await signedRequest({ evmAddress: longZero }), checks());
  assert.equal(!r1.ok && r1.status, 422);
  assert.match(!r1.ok ? r1.error : "", /long-zero/);
  const r2 = await validateClaim(
    await signedRequest(),
    checks({ mirrorAccount: async () => mirrorFor(seller.publicKey, longZero) }),
  );
  assert.equal(!r2.ok && r2.status, 422);
  assert.match(!r2.ok ? r2.error : "", /no key-derived EVM alias/);
});

test("validateClaim rejects a signature by someone else, a rotated key, ED25519 and missing names", async () => {
  const forged = { ...(await signedRequest()), signature: (await signedRequest({}, stranger)).signature };
  assert.equal((await validateClaim(forged, checks())) .ok, false);

  const rotated = await validateClaim(
    await signedRequest(),
    checks({ mirrorAccount: async () => mirrorFor(stranger.publicKey, seller.address) }),
  );
  assert.match(!rotated.ok ? rotated.error : "", /current key/);

  const ed = await validateClaim(
    await signedRequest(),
    checks({ mirrorAccount: async () => ({ ...mirrorFor(seller.publicKey, seller.address), keyType: "ED25519" }) }),
  );
  assert.match(!ed.ok ? ed.error : "", /ECDSA/);

  const aliasMismatch = await validateClaim(
    await signedRequest(),
    checks({ mirrorAccount: async () => mirrorFor(seller.publicKey, stranger.address) }),
  );
  assert.match(!aliasMismatch.ok ? aliasMismatch.error : "", /EVM alias/);

  const missing = await validateClaim(await signedRequest(), checks({ listing: async () => null }));
  assert.equal(!missing.ok && missing.status, 404);
});

test("existingClaimCovers: same account with a valid proof that lasts as long", async () => {
  const req = await signedRequest();
  const listing = { hederaAccount: "0.0.7001", ownedAccounts: decodeOwnedAccounts(encodeOwnedAccounts([seller.address])) };
  const existing = decodeConsentProof(encodeConsentProof(req.expiresAt, req.signature));
  assert.ok(await existingClaimCovers(req, listing, existing, NOW));
  assert.equal(await existingClaimCovers(req, { ...listing, ownedAccounts: [] }, existing, NOW), false);
  assert.equal(await existingClaimCovers(req, listing, null, NOW), false);
  // A re-sign moments later (slightly later expiry) is the same claim; a real extension is a renewal.
  assert.ok(await existingClaimCovers({ ...req, expiresAt: req.expiresAt + 60n }, listing, existing, NOW));
  const renewal = { ...req, expiresAt: req.expiresAt + BigInt(RENEW_AFTER_SECONDS) + 1n };
  assert.equal(await existingClaimCovers(renewal, listing, existing, NOW), false);
  assert.equal(await existingClaimCovers(req, listing, existing, Number(req.expiresAt)), false);
});

test("parseEcdsaPrivateKey accepts hex and Hedera DER forms", () => {
  const hex = "a".repeat(64);
  assert.equal(parseEcdsaPrivateKey(`0x${hex}`), `0x${hex}`);
  assert.equal(parseEcdsaPrivateKey(hex.toUpperCase()), `0x${hex}`);
  assert.equal(parseEcdsaPrivateKey(`3030020100300706052b8104000a04220420${hex}`), `0x${hex}`);
  assert.equal(parseEcdsaPrivateKey(`302e0201010420${hex}a00706052b8104000a`), `0x${hex}`);
  // ED25519 DER keys are refused.
  assert.throws(() => parseEcdsaPrivateKey(`302e020100300506032b657004220420${hex}`));
});

test("parseMirrorAccount reads the mirror node shape", () => {
  const a = parseMirrorAccount({
    account: "0.0.11699103",
    evm_address: "0x43f3325ce07720bf3870fed0063f54e3efdaaae3",
    key: { _type: "ECDSA_SECP256K1", key: "036a8926b9adafc4823daad4dbcb34bd0e94af468703516e7b973453037558f83f" },
    deleted: false,
  });
  assert.equal(a?.keyType, "ECDSA_SECP256K1");
  assert.equal(a?.evmAddress, "0x43f3325ce07720bf3870fed0063f54e3efdaaae3");
  assert.equal(parseMirrorAccount({}), null);
});
