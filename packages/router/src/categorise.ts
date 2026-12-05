// Categorisation: an LLM reads each seller's own 402 description and its ENS agent-context and
// files it under price-signal, risk, pool-health or other, with a one-line reason.
// Verdicts are cached in a JSON file and only recomputed when the seller's text changes.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { Category } from "@ix/shared";

export interface CategoryInput {
  ens: string;
  name: string;
  endpoint: string;
  method: string;
  /** From the seller's 402 terms. */
  description?: string | undefined;
  /** ENSIP-26 agent-context record. */
  agentContext?: string | undefined;
}

export const CategoryVerdict = z.object({
  category: Category,
  reason: z.string(),
  model: z.string(),
  inputHash: z.string(),
  at: z.string(),
});
export type CategoryVerdict = z.infer<typeof CategoryVerdict>;
export type CategoryCache = Record<string, CategoryVerdict>;

export type Classifier = (input: CategoryInput) => Promise<{ category: Category; reason: string }>;

export const inputHash = (i: CategoryInput) =>
  createHash("sha256")
    .update(JSON.stringify([i.name, i.endpoint, i.method, i.description ?? "", i.agentContext ?? ""]))
    .digest("hex")
    .slice(0, 16);

export function loadCategories(path: string): CategoryCache {
  if (!existsSync(path)) return {};
  const parsed = z.record(CategoryVerdict).safeParse(JSON.parse(readFileSync(path, "utf8")));
  return parsed.success ? parsed.data : {};
}

export function saveCategories(path: string, cache: CategoryCache): void {
  const sorted = Object.fromEntries(Object.entries(cache).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(path, JSON.stringify(sorted, null, 2) + "\n");
}

const SYSTEM = `You sort paid API endpoints ("sellers") for a broker that assembles a pre-trade pack before an HBAR-USDC swap on Hedera.
Pick exactly one category:
- price-signal: prices, quotes, spreads, price gaps between venues, forecasts, market regime or sentiment signals.
- risk: a go/no-go ruling or risk assessment for a trade, a token, an account or a counterparty; safety and verification checks.
- pool-health: state of a liquidity pool: depth, reserves, liquidity, pool-vs-market gap, pool risk.
- other: anything else (news feeds, search, generic analysis, catalogues, licensing).
Judge by what the endpoint returns, not by its name alone. Answer with JSON only: {"category": "...", "reason": "<one line, at most 20 words>"}.`;

/** Classifier over an OpenAI-compatible chat completions API (Groq by default). */
export function groqClassifier(opts: { apiKey: string; baseUrl?: string; model?: string; fetch?: typeof fetch }): Classifier & { model: string } {
  const base = (opts.baseUrl ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
  const model = opts.model ?? "openai/gpt-oss-120b";
  const f = opts.fetch ?? fetch;
  const classify = async (i: CategoryInput) => {
    const user = JSON.stringify({
      name: i.name,
      endpoint: i.endpoint,
      method: i.method,
      description: i.description ?? null,
      agentContext: i.agentContext ?? null,
    });
    const res = await f(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`LLM answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return parseVerdict(j.choices?.[0]?.message?.content ?? "");
  };
  return Object.assign(classify, { model });
}

export function parseVerdict(text: string): { category: Category; reason: string } {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) throw new Error(`no JSON in LLM answer: ${text.slice(0, 120)}`);
  const j = JSON.parse(m[0]) as { category?: unknown; reason?: unknown };
  const category = Category.parse(String(j.category).trim().toLowerCase());
  const reason = String(j.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  return { category, reason };
}

/** Classify every input whose text changed since its cached verdict. Returns the updated cache and what changed. */
export async function categorise(
  inputs: CategoryInput[],
  cache: CategoryCache,
  classify: Classifier & { model?: string },
  opts: { now?: () => Date; log?: (m: string) => void } = {},
): Promise<{ cache: CategoryCache; changed: string[]; failed: { ens: string; error: string }[] }> {
  const out: CategoryCache = { ...cache };
  const changed: string[] = [];
  const failed: { ens: string; error: string }[] = [];
  for (const i of inputs) {
    const h = inputHash(i);
    if (out[i.ens]?.inputHash === h) continue;
    try {
      const v = await classify(i);
      out[i.ens] = { ...v, model: classify.model ?? "unknown", inputHash: h, at: (opts.now ?? (() => new Date()))().toISOString() };
      changed.push(i.ens);
      opts.log?.(`${i.ens}: ${v.category} (${v.reason})`);
    } catch (e) {
      failed.push({ ens: i.ens, error: (e as Error).message });
    }
  }
  return { cache: out, changed, failed };
}
