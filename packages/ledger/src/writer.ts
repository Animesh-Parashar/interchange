// HCS writer: messages are queued and submitted in order by one background worker, with retries.
// Callers never wait on Hedera; each enqueue returns a promise that resolves (never rejects)
// once the message is on the topic or has been given up on.
import {
  Status,
  TopicMessageSubmitTransaction,
  TransactionId,
  TransactionReceiptQuery,
  type Client,
} from "@hashgraph/sdk";

export interface Submitted {
  topicId: string;
  sequenceNumber: number;
  txId: string;
}

export type WriteResult = ({ ok: true } & Submitted) | { ok: false; error: string; skipped?: boolean };

/** Sends one message; `send` may be called again for a retry of the same message. */
export interface HcsTransport {
  prepare(topicId: string, message: string): { send(): Promise<Submitted> };
}

export interface WriterOptions {
  transport: HcsTransport;
  /** Attempts per message before it is given up on. Default 8. */
  maxAttempts?: number;
  /** First retry delay; doubles each attempt up to maxDelayMs. Default 500 ms / 30 s. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  onError?: (error: string, job: { topicId: string; message: string; attempt: number }) => void;
  sleep?: (ms: number) => Promise<void>;
}

interface Job {
  topicId: string;
  message: string;
  key?: string;
  resolve: (r: WriteResult) => void;
}

export class HcsWriter {
  private readonly queue: Job[] = [];
  private readonly keys = new Set<string>();
  private running: Promise<void> | null = null;
  private readonly idle: (() => void)[] = [];
  readonly failed: { topicId: string; message: string; error: string }[] = [];
  readonly written: Submitted[] = [];

  constructor(private readonly opts: WriterOptions) {}

  /**
   * Queues a message. With a key, a second message with the same key is skipped
   * (e.g. the same ledger line recorded twice by one process).
   */
  enqueue(topicId: string, message: string, key?: string): Promise<WriteResult> {
    if (key && this.keys.has(key)) return Promise.resolve({ ok: false, skipped: true, error: `duplicate ${key}` });
    if (key) this.keys.add(key);
    return new Promise((resolve) => {
      this.queue.push({ topicId, message, key, resolve });
      this.running ??= this.drain().finally(() => {
        this.running = null;
        if (this.queue.length) this.running = this.drain();
        else for (const f of this.idle.splice(0)) f();
      });
    });
  }

  /** Messages waiting or in flight. */
  pending(): number {
    return this.queue.length;
  }

  /** Resolves once the queue is empty. */
  flush(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => this.idle.push(r));
  }

  private async drain(): Promise<void> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
    const max = this.opts.maxAttempts ?? 8;
    const base = this.opts.baseDelayMs ?? 500;
    const cap = this.opts.maxDelayMs ?? 30_000;
    while (this.queue.length) {
      const job = this.queue[0]!;
      let result: WriteResult | null = null;
      let prepared: { send(): Promise<Submitted> } | null = null;
      for (let attempt = 1; attempt <= max && !result; attempt++) {
        try {
          prepared ??= this.opts.transport.prepare(job.topicId, job.message);
          const s = await prepared.send();
          this.written.push(s);
          result = { ok: true, ...s };
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          this.opts.onError?.(error, { topicId: job.topicId, message: job.message, attempt });
          if (attempt === max) {
            this.failed.push({ topicId: job.topicId, message: job.message, error });
            if (job.key) this.keys.delete(job.key);
            result = { ok: false, error };
          } else {
            await sleep(Math.min(cap, base * 2 ** (attempt - 1)));
          }
        }
      }
      this.queue.shift();
      job.resolve(result!);
    }
  }
}

/**
 * Submits with the Hedera SDK. A retry re-sends the same signed transaction while it is still
 * valid, so a submission that landed but whose receipt was lost is not written twice.
 */
export function sdkTransport(client: Client): HcsTransport {
  const VALID_MS = 100_000; // transactions are valid for 120 s by default
  return {
    prepare(topicId, message) {
      let tx: TopicMessageSubmitTransaction | null = null;
      let createdAt = 0;
      return {
        async send() {
          if (!tx || Date.now() - createdAt > VALID_MS) {
            const operator = client.operatorAccountId;
            if (!operator) throw new Error("Hedera client has no operator");
            tx = await new TopicMessageSubmitTransaction()
              .setTopicId(topicId)
              .setMessage(message)
              .setTransactionId(TransactionId.generate(operator))
              .freezeWith(client)
              .signWithOperator(client);
            createdAt = Date.now();
          }
          const txId = tx.transactionId!;
          let receipt;
          try {
            receipt = await (await tx.execute(client)).getReceipt(client);
          } catch (e) {
            const status = (e as { status?: Status }).status;
            if (status !== Status.DuplicateTransaction) throw e;
            receipt = await new TransactionReceiptQuery().setTransactionId(txId).execute(client);
          }
          if (receipt.status !== Status.Success) throw new Error(`topic submit ${receipt.status.toString()}`);
          return {
            topicId,
            sequenceNumber: Number(receipt.topicSequenceNumber?.toString() ?? 0),
            txId: txId.toString(),
          };
        },
      };
    },
  };
}
