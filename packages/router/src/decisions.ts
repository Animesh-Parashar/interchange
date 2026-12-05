// Decision objects (shared Decision schema) and a sink that never throws into the caller.
import type { Candidate, Decision } from "@ix/shared";

export type DecisionSink = (d: Decision) => void | Promise<void>;

export function makeDecision(
  type: Decision["type"],
  orderId: string,
  candidates: Candidate[],
  chosen: string | null,
  reason: string,
  now: Date = new Date(),
): Decision {
  return { v: 1, type, orderId, candidates, chosen, reason, ts: now.toISOString() };
}

/** Hands a decision to the sink; a failing sink is logged, never fatal to the caller. */
export async function emitDecision(sink: DecisionSink | undefined, d: Decision): Promise<Decision> {
  try {
    await sink?.(d);
  } catch (e) {
    console.warn(`decision sink failed for ${d.type} ${d.orderId}: ${e instanceof Error ? e.message : e}`);
  }
  return d;
}
