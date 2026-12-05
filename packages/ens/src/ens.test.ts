import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, keccak256, stringToBytes, type Address } from "viem";
import { ENS_DATA, ENS_TEXT, ROUTER_ONLY_TEXT, SELLER_EDITABLE_TEXT } from "@ix/shared";
import { permissionedResolverAbi } from "./abi.ts";
import {
  adminRole,
  ALL_ROLES,
  assetFromPaymentPreference,
  decodeAgentContext,
  decodeErc7930List,
  dnsEncode,
  encodeAgentContext,
  encodeOwnedAccounts,
  erc7930,
  evmToHederaId,
  hederaIdToEvm,
  keyResource,
  paymentPreferenceFor,
  RESOLVER_ROLES,
  resolverSalt,
  splitName,
  textSetter,
  userRegistrySalt,
} from "./encoding.ts";
import { sellerGrantCalls, sellerKeyGrants, sellerRecordCalls, sellerTextRecords, type SellerListing } from "./records.ts";
import { createSellerResolver, recordsToSeller, type SellerRecords } from "./resolve.ts";
import type { EnsReader } from "./client.ts";

const SELLER: Address = getAddress("0x1504a0b1c2d3e4f5061728394a5b6c7d8e9f2188");
const listing: SellerListing = {
  name: "Naysayer",
  endpoint: "https://naysayer-api.vercel.app/v1/verdict",
  method: "POST",
  price: "10000",
  asset: "0.0.429274",
  payTo: "0.0.11699103",
  category: "risk",
  repo: "https://github.com/duongnq2798/naysayer",
};

test("dnsEncode produces DNS wire format", () => {
  assert.equal(dnsEncode("a.bc.eth"), "0x0161026263036574680" + "0");
  assert.equal(dnsEncode(""), "0x00");
  assert.deepEqual(splitName("wader.interchange.eth"), { label: "wader", parent: "interchange.eth" });
});

test("resolver roles match the deployed PermissionedResolver layout", () => {
  assert.equal(RESOLVER_ROLES.SET_TEXT, 16n);
  assert.equal(RESOLVER_ROLES.SET_DATA, 1n << 24n);
  assert.equal(adminRole(RESOLVER_ROLES.SET_TEXT), 1n << 132n);
  assert.equal(ALL_ROLES.toString(16), "1".repeat(64));
  assert.equal(keyResource("ix.success"), BigInt(keccak256(stringToBytes("ix.success"))));
});

test("seller grants cover exactly the seller-editable keys and never the reliability keys", () => {
  const grants = sellerKeyGrants(SELLER);
  const text = grants.filter((g) => g.kind === "text").map((g) => g.key);
  const data = grants.filter((g) => g.kind === "data").map((g) => g.key);
  assert.deepEqual([...text].sort(), [...SELLER_EDITABLE_TEXT].sort());
  assert.deepEqual(data, [
    "accounts[296]",
    `accounts[296][${SELLER.toLowerCase()}]`,
    "payment-preference",
  ]);
  for (const key of ROUTER_ONLY_TEXT) assert.ok(!grants.some((g) => g.key === key), key);
  for (const g of grants) {
    assert.equal(g.role, g.kind === "text" ? RESOLVER_ROLES.SET_TEXT : RESOLVER_ROLES.SET_DATA);
    assert.equal(g.resource, keyResource(g.key));
  }
});

test("grant calls wrap setters whose key the resolver decodes", () => {
  const name = "naysayer.interchange.eth";
  const calls = sellerGrantCalls(name, SELLER);
  assert.equal(calls.length, 8);
  const keys = calls.map((c) => {
    const outer = decodeFunctionData({ abi: permissionedResolverAbi, data: c });
    assert.equal(outer.functionName, "grantSetterRoles");
    const [setter, account] = outer.args as [`0x${string}`, Address];
    assert.equal(account, SELLER);
    const inner = decodeFunctionData({ abi: permissionedResolverAbi, data: setter });
    assert.equal((inner.args as readonly unknown[])[0], dnsEncode(name));
    return (inner.args as readonly unknown[])[1];
  });
  assert.ok(keys.includes(ENS_TEXT.price));
  assert.ok(!keys.includes(ENS_TEXT.success));
  const t = decodeFunctionData({ abi: permissionedResolverAbi, data: textSetter(name, "ix.price") });
  assert.equal(t.functionName, "setText");
});

test("ERC-7930 / ENSIP-31 payment preference encoding", () => {
  // Hedera testnet USDC (0.0.429274) and native HBAR
  assert.equal(paymentPreferenceFor("0.0.429274"), "0x00010000020128140000000000000000000000000000000000068cda");
  assert.equal(paymentPreferenceFor("HBAR"), "0x0001000002012800");
  // ENSIP-31 Base example: chain 8453 encodes as 02 2105
  assert.equal(erc7930(8453), "0x0001000002210500");
  const both = (paymentPreferenceFor("0.0.429274") + paymentPreferenceFor("HBAR").slice(2)) as `0x${string}`;
  assert.deepEqual(decodeErc7930List(both), [
    { chainId: 296, address: "0x0000000000000000000000000000000000068cda" },
    { chainId: 296 },
  ]);
  assert.equal(assetFromPaymentPreference(both), "0.0.429274");
  assert.equal(assetFromPaymentPreference("0x0001000002012800"), "HBAR");
  assert.equal(assetFromPaymentPreference("0x000100000201"), null); // truncated: ignore whole record
  assert.equal(assetFromPaymentPreference("0x"), null);
  assert.throws(() => decodeErc7930List("0x0002000002012800"));
});

test("Hedera ids map to long-zero EVM addresses and back", () => {
  assert.equal(hederaIdToEvm("0.0.429274"), "0x0000000000000000000000000000000000068cda");
  assert.equal(evmToHederaId("0x0000000000000000000000000000000000068cda"), "0.0.429274");
  assert.equal(evmToHederaId(SELLER), null);
  assert.throws(() => hederaIdToEvm("429274"));
});

test("ENSIP-28 accounts value is abi.encode(address...)", () => {
  assert.equal(encodeOwnedAccounts([SELLER]), `0x000000000000000000000000${SELLER.slice(2).toLowerCase()}`);
  assert.equal(encodeOwnedAccounts([]), "0x");
});

test("salts are deterministic and distinct per name and nonce", () => {
  assert.equal(resolverSalt("a.interchange.eth"), resolverSalt("a.interchange.eth"));
  assert.notEqual(resolverSalt("a.interchange.eth"), resolverSalt("b.interchange.eth"));
  assert.notEqual(resolverSalt("a.interchange.eth", 0n), resolverSalt("a.interchange.eth", 1n));
  assert.notEqual(userRegistrySalt("interchange.eth"), resolverSalt("interchange.eth"));
});

test("agent-context round-trips and tolerates free text", () => {
  const ctx = decodeAgentContext(encodeAgentContext({ name: "Naysayer", method: "POST", repo: "r" }), "x");
  assert.deepEqual(ctx, { name: "Naysayer", method: "POST", repo: "r" });
  assert.deepEqual(decodeAgentContext("A price oracle\nmore", "x"), { name: "A price oracle", method: "GET" });
  assert.deepEqual(decodeAgentContext("", "fallback"), { name: "fallback", method: "GET" });
});

test("listing records map back to a Seller", () => {
  const name = "naysayer.interchange.eth";
  assert.equal(sellerRecordCalls(name, listing).length, 9);
  const text = Object.fromEntries(sellerTextRecords(listing)) as SellerRecords["text"];
  const records: SellerRecords = {
    text: { ...text, [ENS_TEXT.probes]: "4", [ENS_TEXT.success]: "0.75", [ENS_TEXT.lastOk]: "2026-12-05T10:00:00Z" },
    data: { [ENS_DATA.paymentPreference]: paymentPreferenceFor(listing.asset), [ENS_DATA.accountsHedera]: "0x" },
  };
  const s = recordsToSeller(name, records);
  assert.ok(s);
  assert.equal(s.ens, name);
  assert.equal(s.name, "Naysayer");
  assert.equal(s.method, "POST");
  assert.equal(s.asset, "0.0.429274");
  assert.equal(s.price, "10000");
  assert.equal(s.payTo, "0.0.11699103");
  assert.equal(s.status, "live");
  assert.deepEqual(s.reliability, { probes: 4, success: 0.75, lastOk: "2026-12-05T10:00:00Z", consecutiveFails: 0 });

  const fresh = recordsToSeller(name, { ...records, text: { ...records.text, [ENS_TEXT.probes]: "0" } });
  assert.equal(fresh?.status, "unverified");
  assert.equal(recordsToSeller(name, { ...records, text: { ...records.text, [ENS_TEXT.price]: "cheap" } }), null);
  assert.equal(recordsToSeller(name, { ...records, text: { ...records.text, [ENS_TEXT.agentEndpointX402]: "" } }), null);
});

test("seller resolver caches for ttlMs, refreshes after, and serves the last answer on RPC failure", async () => {
  const name = "naysayer.interchange.eth";
  const text = Object.fromEntries(sellerTextRecords(listing)) as SellerRecords["text"];
  const records: SellerRecords = {
    text,
    data: { [ENS_DATA.paymentPreference]: paymentPreferenceFor(listing.asset), [ENS_DATA.accountsHedera]: "0x" },
  };
  let calls = 0;
  let price = "10000";
  let failing = false;
  const load = async () => {
    calls++;
    if (failing) throw new Error("rpc down");
    const r = { ...records, text: { ...records.text, [ENS_TEXT.price]: price } };
    return { seller: recordsToSeller(name, r)!, resolver: SELLER, records: r };
  };
  const reader = {} as EnsReader; // never touched: load is injected
  const cached = createSellerResolver(reader, { ttlMs: 60_000, load });
  assert.equal((await cached.resolveSeller(name))?.price, "10000");
  price = "20000";
  assert.equal((await cached.resolveSeller(name.toUpperCase()))?.price, "10000");
  assert.equal(calls, 1);
  cached.invalidate(name);
  assert.equal((await cached.resolveSeller(name))?.price, "20000");

  const live = createSellerResolver(reader, { ttlMs: 0, load });
  price = "30000";
  assert.equal((await live.resolveSeller(name))?.price, "30000");
  failing = true;
  assert.equal((await live.resolveSeller(name))?.price, "30000");
  const cold = createSellerResolver(reader, { ttlMs: 0, load });
  await assert.rejects(cold.resolveSeller(name), /rpc down/);
});
