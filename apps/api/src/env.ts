// Imported first by the server: unset configuration that is empty, a template placeholder, or malformed,
// so a fresh clone starts read-only (catalogue, board, /resolve) instead of failing on a half-filled .env.
const FORMATS: Record<string, RegExp> = {
  HEDERA_ACCOUNT_ID: /^\d+\.\d+\.\d+$/,
  HEDERA_PRIVATE_KEY: /^(0x)?[0-9a-fA-F]{64,}$/,
  HCS_LEDGER_TOPIC: /^\d+\.\d+\.\d+$/,
  HCS_DECISION_TOPIC: /^\d+\.\d+\.\d+$/,
  SEPOLIA_RPC_URL: /^https?:\/\/\S+$/,
  ENS_ROUTER_PRIVATE_KEY: /^0x[0-9a-fA-F]{64}$/,
  GROQ_API_KEY: /^\S{8,}$/,
};

export function sanitizeEnv(env: Record<string, string | undefined> = process.env): string[] {
  const unset: string[] = [];
  for (const [key, format] of Object.entries(FORMATS)) {
    const raw = env[key];
    if (raw === undefined) continue;
    const value = raw.replace(/\s+#.*$/, "").trim();
    if (format.test(value)) env[key] = value;
    else {
      delete env[key];
      if (value) unset.push(key);
    }
  }
  return unset;
}

const ignored = sanitizeEnv();
if (ignored.length) console.warn(`ignoring malformed or placeholder settings: ${ignored.join(", ")}`);
