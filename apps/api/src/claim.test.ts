import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { consentKey, type ClaimListing, type ExistingClaim, type MirrorAccount } from "@ix/ens";
import { createApp } from "./app.ts";
import { claimRoutes, rateLimiter, type ClaimDeps } from "./claim.ts";

type Hex = `0x${string}`;
const NAME = "claim-demo.ix-test.eth";
const NOW = 1_800_000_000;
const newKey = () => consentKey(`0x${randomBytes(32).toString("hex")}` as Hex);
const seller = newKey();
const stranger = newKey();

function harness(over: Partial<ClaimDeps> = {}, mirror?: Partial<MirrorAccount>) {
  const state = {
    listing: { hederaAccount: "0.0.7001", ownedAccounts: [] } as ClaimListing,
    proof: null as ExistingClaim,
    roles: false,
    writes: [] as string[],
  };
  const deps: ClaimDeps = {
    parentName: "ix-test.eth",
    checks: {
      nowSec: () => NOW,
      listing: async (ens) => (ens === NAME ? state.listing : null),
      mirrorAccount: async (id) =>
        id === "0.0.7001"
          ? {
              account: id,
              evmAddress: seller.address.toLowerCase(),
              keyType: "ECDSA_SECP256K1",
              key: seller.compressedKey.slice(2),
              deleted: false,
              ...mirror,
            }
          : null,
    },
    existingProof: async () => state.proof,
    hasSellerRoles: async () => state.roles,
    writeClaim: async (_label, account, expiresAt, signature) => {
      state.writes.push("claim");
      state.listing = { ...state.listing, ownedAccounts: [account] };
      state.proof = { expiresAt, signature };
      return `0x${"aa".repeat(32)}`;
    },
    grantRoles: async () => {
      state.writes.push("grant");
      state.roles = true;
      return `0x${"bb".repeat(32)}`;
    },
    rateLimit: { post: { max: 100, windowMs: 60_000 }, get: { max: 100, windowMs: 60_000 } },
    ...over,
  };
  const app = createApp({ sellers: () => [], tape: () => [], claim: claimRoutes(deps) });
  return { app, state };
}

async function body(key = seller, over: Record<string, unknown> = {}) {
  const expiresAt = (over.expiresAt as number | undefined) ?? NOW + 30 * 86_400;
  const ens = (over.ens as string | undefined) ?? NAME;
  const signature = await key.sign({ ensName: ens, account: key.address, expiresAt: BigInt(expiresAt) });
  return { ens, hederaAccount: "0.0.7001", evmAddress: key.address, signature, expiresAt, ...over };
}

const post = (app: ReturnType<typeof createApp>, b: unknown, ip = "1.2.3.4") =>
  app.request("/claim", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(b),
  });

test("GET /claim/:ens/typed-data defaults to the payTo account's EVM alias", async () => {
  const { app } = harness();
  const res = await app.request(`/claim/${NAME}/typed-data?expiresAt=${NOW + 100}`);
  assert.equal(res.status, 200);
  const j = (await res.json()) as {
    account: string;
    hederaAccount: string;
    typedData: { domain: { chainId: number }; primaryType: string; message: { accountChainId: string; expiresAt: string } };
  };
  assert.equal(j.account, seller.address);
  assert.equal(j.hederaAccount, "0.0.7001");
  assert.equal(j.typedData.domain.chainId, 11155111);
  assert.equal(j.typedData.primaryType, "Consent");
  assert.equal(j.typedData.message.accountChainId, "296");
  assert.equal(j.typedData.message.expiresAt, String(NOW + 100));

  assert.equal((await app.request(`/claim/x.other.eth/typed-data`)).status, 400);
  assert.equal((await app.request(`/claim/nobody.ix-test.eth/typed-data`)).status, 404);
  const explicit = await app.request(`/claim/${NAME}/typed-data?account=${stranger.address.toLowerCase()}`);
  assert.equal(((await explicit.json()) as { account: string }).account, stranger.address);
});

test("POST /claim writes records and grants roles, then is idempotent", async () => {
  const { app, state } = harness();
  const b = await body();
  const first = await post(app, b);
  const j1 = (await first.json()) as { status: string; txs: Record<string, { hash: string; etherscan: string }>; rights: { routerOnly: string[] } };
  assert.equal(first.status, 200, JSON.stringify(j1));
  assert.equal(j1.status, "claimed");
  assert.deepEqual(Object.keys(j1.txs).sort(), ["claimRecords", "grantRoles"]);
  assert.match(j1.txs.claimRecords!.etherscan, /sepolia\.etherscan\.io\/tx\/0x/);
  assert.deepEqual(j1.rights.routerOnly, ["ix.probes", "ix.success", "ix.last-ok"]);

  const again = await post(app, b);
  const j2 = (await again.json()) as { status: string; txs: object };
  assert.equal(again.status, 200);
  assert.equal(j2.status, "already-claimed");
  assert.deepEqual(j2.txs, {});
  assert.deepEqual(state.writes, ["claim", "grant"]);

  // Re-signing a day later is still the same claim.
  const resigned = await post(app, await body(seller, { expiresAt: NOW + 31 * 86_400 }));
  assert.equal(((await resigned.json()) as { status: string }).status, "already-claimed");

  // Renewal that extends the expiry by months rewrites the proof only.
  const renewed = await post(app, await body(seller, { expiresAt: NOW + 120 * 86_400 }));
  assert.equal(((await renewed.json()) as { status: string }).status, "claimed");
  assert.deepEqual(state.writes, ["claim", "grant", "claim"]);
});

test("POST /claim refuses a stranger, expired consents, long-zero aliases and bad bodies", async () => {
  const { app, state } = harness();
  // Stranger signs for its own address but names the seller's payTo account.
  const r1 = await post(app, await body(stranger));
  assert.equal(r1.status, 403);
  // Stranger names its own account: not the subname's payTo.
  const r2 = await post(app, await body(stranger, { hederaAccount: "0.0.9999" }));
  assert.equal(r2.status, 403);
  assert.match(((await r2.json()) as { error: string }).error, /not the payTo/);
  const r3 = await post(app, await body(seller, { expiresAt: NOW - 10 }));
  assert.equal(r3.status, 422);
  const r4 = await post(app, { ...(await body()), evmAddress: "0x0000000000000000000000000000000000001b59" });
  assert.equal(r4.status, 422);
  const r5 = await post(app, { ens: NAME });
  assert.equal(r5.status, 400);
  const r6 = await post(app, await body(seller, { ens: "claim-demo.other.eth" }));
  assert.equal(r6.status, 400);
  assert.deepEqual(state.writes, []);

  const { app: noAlias } = harness({}, { evmAddress: "0x0000000000000000000000000000000000001b59" });
  const r7 = await post(noAlias, await body());
  assert.equal(r7.status, 422);
  assert.match(((await r7.json()) as { error: string }).error, /long-zero/);
});

test("POST /claim is rate limited per client", async () => {
  const { app } = harness({ rateLimit: { post: { max: 2, windowMs: 60_000 }, get: { max: 2, windowMs: 60_000 } } });
  const b = { ens: NAME };
  assert.equal((await post(app, b, "9.9.9.9")).status, 400);
  assert.equal((await post(app, b, "9.9.9.9")).status, 400);
  const limited = await post(app, b, "9.9.9.9");
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  assert.equal((await post(app, b, "8.8.8.8")).status, 400);
});

test("rateLimiter resets after the window", () => {
  const check = rateLimiter({ max: 1, windowMs: 1000 });
  assert.ok(check("a", 0).ok);
  assert.equal(check("a", 500).ok, false);
  assert.ok(check("a", 1000).ok);
});

test("/claim answers 503 when claims are not configured", async () => {
  const app = createApp({ sellers: () => [], tape: () => [], claim: claimRoutes(undefined) });
  assert.equal((await app.request("/claim", { method: "POST", body: "{}" })).status, 503);
  assert.equal((await app.request(`/claim/${NAME}/typed-data`)).status, 503);
});
