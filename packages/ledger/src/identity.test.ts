import { test } from "node:test";
import assert from "node:assert/strict";
import { registrationPayload } from "./identity.ts";

test("directory listing is an x402 agent tied to the router's Hedera account", () => {
  const p = registrationPayload({
    accountId: "0.0.11735107",
    privateKey: "unused",
    network: "testnet",
    endpoint: "https://interchange.example/",
    identity: { accountId: "0.0.11735107", network: "testnet", did: "did:hedera:testnet:abc_0.0.1", uaid: "uaid:did:abc", createdAt: "" },
    ledgerTopic: "0.0.11748897",
  });
  assert.equal(p.communicationProtocol, "x402");
  assert.equal(p.registry, "hashgraph-online");
  assert.deepEqual(p.additionalRegistries, []);
  assert.equal(p.metadata.nativeId, "hedera:testnet:0.0.11735107");
  assert.equal(p.profile.properties.discovery, "https://interchange.example/.well-known/x402");
  assert.equal(p.profile.properties.hcs14Uaid, "uaid:did:abc");
  assert.ok(!JSON.stringify(p).includes("unused"));
});
