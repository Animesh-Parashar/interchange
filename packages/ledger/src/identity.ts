// The router's agent identity: an HCS-14 Universal Agent ID wrapping a did:hedera issued for
// the router's own account, and its listing in the HOL Registry Broker as an x402 agent.
// Kept out of the package index: the standards SDK is large and the API server does not need it.
import { PrivateKey, type Client } from "@hashgraph/sdk";

// The SDK's published .d.ts files use extensionless relative imports, which NodeNext resolution
// cannot follow, so the few members used here are typed locally and the SDK is loaded on demand.
type RegisterResponse = { success?: boolean; status?: string; uaid?: string; attemptId?: string | null };
interface StandardsSdk {
  HCS14Client: new (o: { client?: unknown; network?: string }) => {
    createDidWithUaid(o: {
      issue: { method: "hedera"; client: unknown };
      uid?: string;
      proto?: string;
      nativeId?: string;
    }): Promise<{ did: string; uaid: string }>;
  };
  RegistryBrokerClient: new (o: { baseUrl?: string }) => {
    authenticateWithLedgerCredentials(o: {
      accountId: string;
      network: string;
      hederaPrivateKey?: string;
      expiresInMinutes?: number;
      label?: string;
    }): Promise<unknown>;
    getRegistrationQuote(p: unknown): Promise<{
      requiredCredits: number;
      availableCredits?: number | null;
      shortfallCredits?: number | null;
      estimatedHbar?: number | null;
    }>;
    registerAgent(p: unknown): Promise<RegisterResponse>;
    waitForRegistrationCompletion(attemptId: string, o?: { timeoutMs?: number }): Promise<{ status: string; uaid?: string | null }>;
  };
  isSuccessRegisterAgentResponse(r: RegisterResponse): r is RegisterResponse & { uaid: string };
  isPendingRegisterAgentResponse(r: RegisterResponse): r is RegisterResponse & { attemptId?: string | null };
}
const loadSdk = () => import("@hashgraphonline/standards-sdk") as unknown as Promise<StandardsSdk>;

// HCS-11 profile enums: ProfileType.AI_AGENT, AIAgentType.AUTONOMOUS, AIAgentCapability.*
const AI_AGENT = 1;
const AUTONOMOUS = 1;
const CAPABILITY = { DATA_INTEGRATION: 8, MARKET_INTELLIGENCE: 9, MULTI_AGENT_COORDINATION: 16, API_INTEGRATION: 17 };

export const REGISTRY_BROKER_URL = "https://hol.org/registry/api/v1";

export interface AgentIdentity {
  accountId: string;
  network: "testnet" | "mainnet";
  did: string;
  uaid: string;
  createdAt: string;
}

/** Issues a did:hedera for the operator account (one HCS message) and wraps it in an HCS-14 UAID. */
export async function createAgentIdentity(client: Client, network: "testnet" | "mainnet"): Promise<AgentIdentity> {
  const accountId = client.operatorAccountId?.toString();
  if (!accountId) throw new Error("Hedera client has no operator");
  const { HCS14Client } = await loadSdk();
  const hcs14 = new HCS14Client({ client, network });
  const { did, uaid } = await hcs14.createDidWithUaid({
    issue: { method: "hedera", client },
    proto: "x402",
    uid: accountId,
    nativeId: `hedera:${network}:${accountId}`,
  });
  return { accountId, network, did, uaid, createdAt: new Date().toISOString() };
}

export interface RegistrationInput {
  accountId: string;
  privateKey: string;
  network: "testnet" | "mainnet";
  endpoint: string;
  identity?: AgentIdentity;
  ledgerTopic?: string;
  decisionTopic?: string;
}

export function registrationPayload(r: RegistrationInput) {
  return {
    profile: {
      version: "1.0.0",
      type: AI_AGENT,
      display_name: "Interchange",
      alias: "interchange",
      bio: "x402 broker agent on Hedera. Buy once, and Interchange buys the parts of the answer from other agents' x402 endpoints, pays each from its own account and keeps a margin. Sellers are ENSv2 subnames; books and decisions are public on HCS.",
      aiAgent: {
        type: AUTONOMOUS,
        model: "interchange-router",
        capabilities: [
          CAPABILITY.MULTI_AGENT_COORDINATION,
          CAPABILITY.MARKET_INTELLIGENCE,
          CAPABILITY.API_INTEGRATION,
          CAPABILITY.DATA_INTEGRATION,
        ],
      },
      properties: {
        hederaAccount: r.accountId,
        ...(r.identity ? { did: r.identity.did, hcs14Uaid: r.identity.uaid } : {}),
        ...(r.ledgerTopic ? { ledgerTopic: r.ledgerTopic } : {}),
        ...(r.decisionTopic ? { decisionTopic: r.decisionTopic } : {}),
        discovery: `${r.endpoint.replace(/\/$/, "")}/.well-known/x402`,
      },
    },
    registry: "hashgraph-online",
    communicationProtocol: "x402",
    endpoint: r.endpoint,
    additionalRegistries: [] as string[],
    metadata: {
      provider: "Interchange",
      category: "agent-broker",
      nativeId: `hedera:${r.network}:${r.accountId}`,
      publicUrl: r.endpoint,
    },
  };
}

export type RegistrationOutcome =
  | { status: "registered"; uaid: string; attemptId?: string }
  | {
      status: "needs-credits";
      requiredCredits: number;
      availableCredits: number | null;
      shortfallCredits: number;
      estimatedHbar: number | null;
    }
  | { status: "failed"; error: string };

/**
 * Registers in the HOL Registry Broker with ledger (Hedera key) authentication. Never buys
 * credits: when the quote shows a shortfall it stops and reports it.
 */
export async function registerInDirectory(r: RegistrationInput, baseUrl = REGISTRY_BROKER_URL): Promise<RegistrationOutcome> {
  const { RegistryBrokerClient, isPendingRegisterAgentResponse, isSuccessRegisterAgentResponse } = await loadSdk();
  const rb = new RegistryBrokerClient({ baseUrl });
  await rb.authenticateWithLedgerCredentials({
    accountId: r.accountId,
    network: `hedera:${r.network}`,
    // DER carries the key type; a bare hex key would be read as ED25519 and fail the account check.
    hederaPrivateKey: PrivateKey.fromStringECDSA(r.privateKey.replace(/^0x/, "")).toStringDer(),
    expiresInMinutes: 30,
    label: "interchange",
  });
  const payload = registrationPayload(r);
  const quote = await rb.getRegistrationQuote(payload);
  const shortfall = quote.shortfallCredits ?? 0;
  if (shortfall > 0) {
    return {
      status: "needs-credits",
      requiredCredits: quote.requiredCredits,
      availableCredits: quote.availableCredits ?? null,
      shortfallCredits: shortfall,
      estimatedHbar: quote.estimatedHbar ?? null,
    };
  }
  const reg = await rb.registerAgent(payload);
  if (isSuccessRegisterAgentResponse(reg)) return { status: "registered", uaid: reg.uaid };
  if (isPendingRegisterAgentResponse(reg) && reg.attemptId) {
    const done = await rb.waitForRegistrationCompletion(reg.attemptId, { timeoutMs: 300_000 });
    if (done.uaid) return { status: "registered", uaid: done.uaid, attemptId: reg.attemptId };
    return { status: "failed", error: `registration ${done.status}` };
  }
  return { status: "failed", error: JSON.stringify(reg).slice(0, 500) };
}
