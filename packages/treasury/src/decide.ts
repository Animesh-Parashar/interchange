// The model's part: given the facts and the policy it answers SWAP or HOLD, how much HBAR, and why.
// Its answer must be exactly {action, hbarIn, reason}; anything else is rejected and the cycle holds.
import { z } from "zod";
import type { Policy } from "./policy.ts";

export const ModelDecision = z
  .object({
    action: z.enum(["SWAP", "HOLD"]),
    hbarIn: z.number().finite().nonnegative(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict()
  .refine((d) => (d.action === "SWAP" ? d.hbarIn > 0 : d.hbarIn === 0), {
    message: "SWAP needs hbarIn > 0 and HOLD needs hbarIn = 0",
  });
export type ModelDecision = z.infer<typeof ModelDecision>;

export type Parsed = { ok: true; decision: ModelDecision } | { ok: false; error: string };

/** Parses the model's text. Only a bare JSON object matching the schema is accepted. */
export function parseModelDecision(text: string): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim());
  } catch {
    return { ok: false, error: "answer is not JSON" };
  }
  const r = ModelDecision.safeParse(raw);
  if (!r.success) return { ok: false, error: r.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ") };
  return { ok: true, decision: r.data };
}

/** Everything the model sees. Amounts are in whole units so it does not have to convert. */
export interface Facts {
  balances: { hbar: number; usdc: number };
  demand: {
    usdcPerOrder: number;
    hbarPerOrder: number;
    basis: string;
    ordersSeenLast24h: number;
    expectedOrders: number;
    pendingUsdc: number;
    /** Packs the USDC on hand should cover: the larger of keepUsdcForPacks and the expected orders. */
    targetPacks: number;
    /** The larger of the USDC for the next targetPacks packs and the operator's float. */
    targetUsdc: number;
    /** Minimum USDC the human operator wants on hand (policy, not demand). */
    operatorFloatUsdc: number;
    /** Which of the two set targetUsdc. */
    targetBasis: "pack demand" | "operator float";
    /** How much USDC is missing to reach the target (0 when covered). */
    shortfallUsdc: number;
    usdcSellers: string[];
  };
  runwayOrders: { usdc: number | null; hbar: number | null };
  hbarUsd: {
    chainlink: { price: number; ageMin: number } | null;
    networkRate: number | null;
    bought: { price: number; seller: string } | null;
  };
  pool: {
    venue: string;
    usdcPerHbar1: number | null;
    usdcPerHbarAtMax: number | null;
    gapToOracleBps: number | null;
  };
  swappedTodayHbar: number;
}

export interface DecideResult {
  model: string;
  raw: string;
  parsed: Parsed;
}

export type Decider = (facts: Facts, policy: Policy) => Promise<DecideResult>;

export function policyForModel(p: Policy) {
  return {
    keepUsdcForPacks: p.usdcOrders,
    operatorUsdcFloat: p.usdcFloat,
    maxSwapHbar: p.maxSwapHbar,
    dailyCapHbar: p.dailyHbar,
    everySwapNeedsHumanApproval: true,
    hbarReserve: p.hbarReserve,
    maxPoolGapToOracleBps: p.maxPoolGapBps,
    maxBoughtPriceGapToOracleBps: p.maxSignalGapBps,
  };
}

export const SYSTEM = `You run the treasury of Interchange, an agent that buys data from other agents on Hedera.
Most revenue arrives in HBAR, but some sellers charge USDC (token 0.0.429274). You decide whether to swap HBAR to USDC on SaucerSwap now.
Rules of thumb:
- demand.usdcPerOrder is the USDC one pre-trade pack spends on USDC-priced sellers (such as Naysayer, which packs prefer); demand.targetUsdc is the larger of the USDC for the next demand.targetPacks packs and the operator's USDC float (a policy the human operator set; demand.targetBasis says which applies), and demand.shortfallUsdc is what is missing. Say in the reason which one drives the target.
- Swap when shortfallUsdc > 0, sized to close it (convert at the pool price), rounded to a sensible amount, at most maxSwapHbar and within the daily cap left.
- Hold when USDC already covers the policy, when HBAR above the reserve is short, when the pool pays more than maxPoolGapToOracleBps under the Chainlink price, when the bought price disagrees with Chainlink by more than maxBoughtPriceGapToOracleBps, or when prices are missing.
- Prefer a smaller swap to a larger one when the pool is thin.
Code checks caps and the minimum output after you, Naysayer rules on the swap, and a human approves every swap; you only choose. Do not invent need: use the numbers given.
Answer with JSON only, exactly: {"action":"SWAP"|"HOLD","hbarIn":<HBAR number, 0 for HOLD>,"reason":"<one or two sentences citing the numbers that decided it>"}`;

/** Decider over an OpenAI-compatible chat completions API (Groq by default). */
export function groqDecider(opts: { apiKey: string; baseUrl?: string; model?: string; fetch?: typeof fetch }): Decider {
  const base = (opts.baseUrl ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
  const model = opts.model ?? "openai/gpt-oss-120b";
  const f = opts.fetch ?? fetch;
  return async (facts, policy) => {
    const res = await f(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: JSON.stringify({ policy: policyForModel(policy), facts }) },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`model answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { model?: string; choices?: { message?: { content?: string } }[] };
    const raw = j.choices?.[0]?.message?.content ?? "";
    return { model: j.model ?? model, raw, parsed: parseModelDecision(raw) };
  };
}
