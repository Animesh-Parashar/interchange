// The agent's books on HCS: one call per money movement or decision, fire-and-forget.
import type { Client } from "@hashgraph/sdk";
import type { Decision, LedgerLine, PayerLabel } from "@ix/shared";
import { hederaClient } from "./client.ts";
import {
  buildDecision,
  costLine,
  encodeMessage,
  lossLine,
  refundLine,
  revenueLine,
  type DecisionInput,
  type MoneyMove,
} from "./lines.ts";
import { HcsWriter, sdkTransport, type WriteResult, type WriterOptions } from "./writer.ts";

export interface Recorder {
  /** A buyer paid us. Recorded with its label; own-test is never counted as revenue. */
  recordRevenue(m: MoneyMove, label: PayerLabel): Promise<WriteResult>;
  recordCost(m: MoneyMove): Promise<WriteResult>;
  recordRefund(m: MoneyMove, label: PayerLabel): Promise<WriteResult>;
  recordLoss(m: MoneyMove): Promise<WriteResult>;
  recordDecision(d: DecisionInput): Promise<WriteResult>;
  /** Writes an already-built line or decision. */
  write(msg: LedgerLine | Decision): Promise<WriteResult>;
  flush(): Promise<void>;
  readonly writer: HcsWriter;
  readonly topics: { ledger: string; decision: string };
}

export function lineKey(l: Pick<LedgerLine, "type" | "txId">): string {
  return `${l.type}:${l.txId}`;
}

export function createRecorder(opts: { writer: HcsWriter; ledgerTopic: string; decisionTopic: string; log?: (m: string) => void }): Recorder {
  const log = opts.log ?? ((m: string) => console.warn(m));
  const safe = (build: () => LedgerLine | Decision): Promise<WriteResult> => {
    let msg: LedgerLine | Decision;
    let json: string;
    try {
      msg = build();
      json = encodeMessage(msg);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      log(`ledger: not recorded: ${error}`);
      return Promise.resolve({ ok: false, error });
    }
    const isLine = "txId" in msg;
    return opts.writer.enqueue(isLine ? opts.ledgerTopic : opts.decisionTopic, json, isLine ? lineKey(msg as LedgerLine) : undefined);
  };
  return {
    recordRevenue: (m, label) => safe(() => revenueLine(m, label)),
    recordCost: (m) => safe(() => costLine(m)),
    recordRefund: (m, label) => safe(() => refundLine(m, label)),
    recordLoss: (m) => safe(() => lossLine(m)),
    recordDecision: (d) => safe(() => buildDecision(d)),
    write: (msg) => safe(() => msg),
    flush: () => opts.writer.flush(),
    writer: opts.writer,
    topics: { ledger: opts.ledgerTopic, decision: opts.decisionTopic },
  };
}

/** Recorder on the router's account and the topics in HCS_LEDGER_TOPIC / HCS_DECISION_TOPIC; null if unset. */
export function recorderFromEnv(env = process.env, extra: Partial<WriterOptions> & { client?: Client } = {}): Recorder | null {
  const ledgerTopic = env.HCS_LEDGER_TOPIC;
  const decisionTopic = env.HCS_DECISION_TOPIC;
  if (!ledgerTopic || !decisionTopic || !env.HEDERA_ACCOUNT_ID || !env.HEDERA_PRIVATE_KEY) return null;
  const client = extra.client ?? hederaClient();
  const writer = new HcsWriter({
    transport: sdkTransport(client),
    onError: (error, job) => console.warn(`hcs: submit to ${job.topicId} failed (attempt ${job.attempt}): ${error}`),
    ...extra,
  });
  return createRecorder({ writer, ledgerTopic, decisionTopic });
}
