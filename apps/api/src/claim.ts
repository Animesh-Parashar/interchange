// Seller claim: POST /claim and GET /claim/:ens/typed-data.
// A seller proves control of the Hedera account its subname pays (ix.hedera-account) by signing an
// ENSIP-28 consent with that account's ECDSA key. The router then publishes accounts[296] and the
// signed proof on the subname and grants the seller key-scoped edit rights on its own resolver.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { ENS_DATA, MIRROR, ROUTER_ONLY_TEXT, SELLER_EDITABLE_TEXT } from "@ix/shared";
import {
  consentTypedDataJson,
  createEnsWriter,
  decodeConsentProof,
  decodeOwnedAccounts,
  DEFAULT_CONSENT_SECONDS,
  etherscanTx,
  existingClaimCovers,
  fetchMirrorAccount,
  getSubnameState,
  grantSellerRoles,
  hasSellerRoles,
  isLongZeroAddress,
  normalizeAddress,
  readDataRecords,
  resolveSellerUncached,
  splitName,
  validateClaim,
  writeClaimRecords,
  type ClaimChecks,
  type ClaimListing,
  type ClaimRequest,
  type ExistingClaim,
} from "@ix/ens";

type Hex = `0x${string}`;
type Address = Hex;
type Hash = Hex;

export type ClaimDeps = {
  /** e.g. "interchange.eth"; only its direct subnames can be claimed. */
  parentName: string;
  checks: ClaimChecks;
  /** Stored consent proof for `account` on the name, if any. */
  existingProof: (ensName: string, account: Address) => Promise<ExistingClaim>;
  hasSellerRoles: (ensName: string, account: Address) => Promise<boolean>;
  /** Router writes accounts[296] and accounts[296][<addr>]. */
  writeClaim: (label: string, account: Address, expiresAt: bigint, signature: Hex) => Promise<Hash>;
  /** Router grants the seller-editable keys on the seller's resolver. */
  grantRoles: (label: string, account: Address) => Promise<Hash>;
  /** Called after a successful claim so cached listings are re-read. */
  onClaimed?: (ensName: string) => void;
  rateLimit?: { post: RateRule; get: RateRule };
};

type RateRule = { max: number; windowMs: number };
const DEFAULT_RATES = { post: { max: 6, windowMs: 10 * 60_000 }, get: { max: 60, windowMs: 60_000 } };

const ClaimBody = z.object({
  ens: z.string().min(3).max(255),
  hederaAccount: z.string().regex(/^0\.0\.\d+$/, "hederaAccount must look like 0.0.1234"),
  evmAddress: z.string().refine((a) => normalizeAddress(a) !== null, "evmAddress is not an address"),
  signature: z.string().regex(/^0x([0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/, "signature must be 64 or 65 bytes of hex"),
  expiresAt: z.union([z.number().int().positive(), z.string().regex(/^\d{1,15}$/)]),
});

/** Fixed-window counter per client and route. */
export function rateLimiter(rule: RateRule) {
  const hits = new Map<string, { start: number; n: number }>();
  return (key: string, now = Date.now()): { ok: boolean; retryAfterSec: number } => {
    if (hits.size > 10_000) for (const [k, v] of hits) if (now - v.start >= rule.windowMs) hits.delete(k);
    const h = hits.get(key);
    if (!h || now - h.start >= rule.windowMs) {
      hits.set(key, { start: now, n: 1 });
      return { ok: true, retryAfterSec: 0 };
    }
    h.n += 1;
    return { ok: h.n <= rule.max, retryAfterSec: Math.ceil((h.start + rule.windowMs - now) / 1000) };
  };
}

/** Client address: first X-Forwarded-For hop (the API runs behind a proxy), else the socket address. */
function clientIp(c: Context): string {
  const fwd = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (fwd) return fwd;
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress ?? c.req.header("x-real-ip") ?? "unknown";
}

const sigPrefix = (s: string) => `${s.slice(0, 10)}…`;
const errMessage = (e: unknown): string => {
  const short = (e as { shortMessage?: unknown } | null)?.shortMessage;
  return typeof short === "string" ? short : e instanceof Error ? e.message : String(e);
};

/** What a claimed seller may and may not write on its own resolver. */
export const editRights = (account: Address) => ({
  sellerText: [...SELLER_EDITABLE_TEXT],
  sellerData: [ENS_DATA.accountsHedera, ENS_DATA.accountsHederaProof(account), ENS_DATA.paymentPreference],
  routerOnly: [...ROUTER_ONLY_TEXT],
});

export function claimRoutes(deps: ClaimDeps | undefined): Hono {
  const app = new Hono();
  if (!deps) {
    const off = (c: Context) => c.json({ error: "claims not configured (needs SEPOLIA_RPC_URL and ENS_ROUTER_PRIVATE_KEY)" }, 503);
    app.post("/", off);
    app.get("/:ens/typed-data", off);
    return app;
  }
  const rates = deps.rateLimit ?? DEFAULT_RATES;
  const postLimit = rateLimiter(rates.post);
  const getLimit = rateLimiter(rates.get);
  const inFlight = new Set<string>();
  const parent = deps.parentName.toLowerCase();

  /** Label of a direct subname of the parent, or null. */
  const labelOf = (ens: string): string | null => {
    try {
      const { label, parent: p } = splitName(ens.toLowerCase());
      return p === parent && /^[a-z0-9-]+$/.test(label) ? label : null;
    } catch {
      return null;
    }
  };

  const limited = (c: Context, check: ReturnType<typeof rateLimiter>) => {
    const r = check(clientIp(c));
    if (r.ok) return null;
    c.header("Retry-After", String(r.retryAfterSec));
    return c.json({ error: "too many requests" }, 429);
  };

  app.get("/:ens/typed-data", async (c) => {
    const tooMany = limited(c, getLimit);
    if (tooMany) return tooMany;
    const ens = (c.req.param("ens") ?? "").toLowerCase();
    if (!labelOf(ens)) return c.json({ error: `${ens} is not a subname of ${parent}` }, 400);
    const now = Math.floor(deps.checks.nowSec());
    const expiresParam = c.req.query("expiresAt");
    if (expiresParam !== undefined && !/^\d{1,15}$/.test(expiresParam)) return c.json({ error: "expiresAt must be unix seconds" }, 400);
    const expiresAt = BigInt(expiresParam ?? now + DEFAULT_CONSENT_SECONDS);

    let hederaAccount: string | undefined;
    let account: Address;
    const accountParam = c.req.query("account");
    if (accountParam) {
      const normalized = normalizeAddress(accountParam);
      if (!normalized) return c.json({ error: "account is not an address" }, 400);
      account = normalized;
    } else {
      // Default to the EVM alias of the subname's current payTo account.
      try {
        const listing = await deps.checks.listing(ens);
        if (!listing) return c.json({ error: `${ens} is not a live seller subname` }, 404);
        hederaAccount = listing.hederaAccount;
        const acct = await deps.checks.mirrorAccount(hederaAccount);
        if (!acct?.evmAddress || isLongZeroAddress(acct.evmAddress) || !normalizeAddress(acct.evmAddress)) {
          return c.json({ error: `${hederaAccount} has no key-derived EVM alias; pass ?account=0x...` }, 422);
        }
        account = normalizeAddress(acct.evmAddress)!;
      } catch (e) {
        console.warn(`claim typed-data ${ens}: ${errMessage(e)}`);
        return c.json({ error: "ENS or mirror node unavailable, try again shortly" }, 502);
      }
    }
    const typedData = consentTypedDataJson({ ensName: ens, account, expiresAt });
    return c.json({
      ens,
      node: typedData.message.node,
      ...(hederaAccount ? { hederaAccount } : {}),
      account,
      expiresAt: expiresAt.toString(),
      typedData,
      submit: {
        method: "POST",
        path: "/claim",
        body: { ens, hederaAccount: hederaAccount ?? "0.0.<payTo account>", evmAddress: account, signature: "0x<65-byte signature>", expiresAt: Number(expiresAt) },
      },
    });
  });

  app.post("/", async (c) => {
    const tooMany = limited(c, postLimit);
    if (tooMany) return tooMany;
    const parsed = ClaimBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "bad request", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400);
    }
    const b = parsed.data;
    const ens = b.ens.toLowerCase();
    const label = labelOf(ens);
    if (!label) return c.json({ error: `${ens} is not a subname of ${parent}` }, 400);
    const req: ClaimRequest = {
      ens,
      hederaAccount: b.hederaAccount,
      evmAddress: normalizeAddress(b.evmAddress)!,
      signature: b.signature as Hex,
      expiresAt: BigInt(b.expiresAt),
    };
    const tag = `claim ${ens} by ${req.hederaAccount}/${req.evmAddress} sig ${sigPrefix(req.signature)}`;
    if (inFlight.has(ens)) return c.json({ error: "a claim for this name is in progress" }, 409);
    inFlight.add(ens);
    try {
      const valid = await validateClaim(req, deps.checks);
      if (!valid.ok) {
        console.log(`${tag}: rejected (${valid.error})`);
        return c.json({ error: valid.error }, valid.status);
      }
      const now = deps.checks.nowSec();
      const [existing, hasRoles] = await Promise.all([
        deps.existingProof(ens, req.evmAddress),
        deps.hasSellerRoles(ens, req.evmAddress),
      ]);
      const covered = await existingClaimCovers(req, valid.listing, existing, now);
      const txs: Record<string, { hash: Hash; etherscan: string }> = {};
      const tx = (hash: Hash) => ({ hash, etherscan: etherscanTx(hash) });
      if (!covered) txs.claimRecords = tx(await deps.writeClaim(label, req.evmAddress, req.expiresAt, req.signature));
      if (!hasRoles) txs.grantRoles = tx(await deps.grantRoles(label, req.evmAddress));
      const fresh = Object.keys(txs).length > 0;
      if (fresh) deps.onClaimed?.(ens);
      const proof = covered && existing ? existing : { expiresAt: req.expiresAt, signature: req.signature };
      console.log(`${tag}: ${fresh ? `written (${Object.keys(txs).join(", ")})` : "already claimed"}`);
      return c.json({
        status: fresh ? "claimed" : "already-claimed",
        ens,
        hederaAccount: req.hederaAccount,
        evmAddress: req.evmAddress,
        records: {
          [ENS_DATA.accountsHedera]: [req.evmAddress],
          [ENS_DATA.accountsHederaProof(req.evmAddress)]: { expiresAt: proof.expiresAt.toString() },
        },
        txs,
        rights: editRights(req.evmAddress),
      });
    } catch (e) {
      console.warn(`${tag}: failed: ${errMessage(e)}`);
      return c.json({ error: `claim failed: ${errMessage(e)}` }, 502);
    } finally {
      inFlight.delete(ens);
    }
  });

  return app;
}

/** Claim wiring from the environment: Sepolia RPC, router key and parent name. Undefined when not configured. */
export function claimDepsFromEnv(opts: { onClaimed?: (ensName: string) => void } = {}): ClaimDeps | undefined {
  if (!process.env.SEPOLIA_RPC_URL || !process.env.ENS_ROUTER_PRIVATE_KEY || !process.env.ENS_PARENT_NAME) return undefined;
  const w = createEnsWriter();
  const mirrorUrl = process.env.MIRROR_URL ?? MIRROR.testnet;
  return {
    parentName: w.parentName,
    checks: {
      nowSec: () => Date.now() / 1000,
      listing: async (ensName): Promise<ClaimListing | null> => {
        const r = await resolveSellerUncached(w, ensName);
        if (!r) return null;
        return { hederaAccount: r.seller.payTo, ownedAccounts: decodeOwnedAccounts(r.records.data[ENS_DATA.accountsHedera]) };
      },
      mirrorAccount: (id) => fetchMirrorAccount(id, mirrorUrl),
    },
    existingProof: async (ensName, account) => {
      const [proof] = await readDataRecords(w, ensName, [ENS_DATA.accountsHederaProof(account)]);
      return decodeConsentProof(proof ?? "0x");
    },
    hasSellerRoles: async (ensName, account) => {
      const s = await getSubnameState(w, splitName(ensName).label);
      return hasSellerRoles(w, s.resolver, account);
    },
    writeClaim: (label, account, expiresAt, signature) => writeClaimRecords(w, label, account, expiresAt, signature),
    grantRoles: (label, account) => grantSellerRoles(w, label, account),
    onClaimed: opts.onClaimed,
  };
}
