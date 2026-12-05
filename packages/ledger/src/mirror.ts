// Mirror node reads for the books: the router's transactions and the ledger topic's messages.
import { MIRROR } from "@ix/shared";

export interface MirrorTransfer {
  account: string;
  amount: number | string;
  is_approval?: boolean;
}

export interface MirrorTokenTransfer extends MirrorTransfer {
  token_id: string;
}

export interface MirrorTx {
  transaction_id: string; // mirror form 0.0.x-sss-nnn
  consensus_timestamp: string;
  name: string;
  result: string;
  charged_tx_fee: number | string;
  nonce?: number;
  entity_id?: string | null;
  memo_base64?: string;
  transfers?: MirrorTransfer[];
  token_transfers?: MirrorTokenTransfer[];
}

export interface TopicMessage {
  sequence_number: number;
  consensus_timestamp: string;
  /** base64 */
  message: string;
  payer_account_id?: string;
  chunk_info?: { number?: number; total?: number } | null;
}

export interface LedgerMirror {
  /** Every transaction that touches the account, oldest first. */
  accountTransactions(accountId: string): Promise<MirrorTx[]>;
  /** Every message on the topic, oldest first. */
  topicMessages(topicId: string): Promise<TopicMessage[]>;
  /** Hedera account id for an EVM address, or null. */
  accountByEvm(evm: string): Promise<string | null>;
}

export function decodeMessage(m: TopicMessage): string {
  return Buffer.from(m.message, "base64").toString("utf8");
}

export function ledgerMirror(
  baseUrl = process.env.MIRROR_URL ?? MIRROR.testnet,
  fetchFn: typeof fetch = fetch,
  opts: { maxPages?: number } = {},
): LedgerMirror {
  const base = baseUrl.replace(/\/$/, "");
  const maxPages = opts.maxPages ?? 50;

  async function getJson(path: string): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchFn(path.startsWith("http") ? path : `${base}${path}`, { signal: AbortSignal.timeout(15_000) });
      if (res.ok) return res.json();
      if (res.status === 404) return null;
      if (attempt >= 2 || (res.status !== 429 && res.status < 500)) throw new Error(`mirror node answered ${res.status} for ${path}`);
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }

  async function pages<T>(first: string, key: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = first;
    for (let i = 0; next && i < maxPages; i++) {
      const body: any = await getJson(next);
      if (!body) break;
      out.push(...((body[key] ?? []) as T[]));
      next = body.links?.next ?? null;
    }
    return out;
  }

  return {
    async accountTransactions(accountId) {
      // Descending: the mirror node's default window for ascending account queries can come back empty.
      const rows = await pages<MirrorTx>(`/api/v1/transactions?account.id=${accountId}&order=desc&limit=100`, "transactions");
      return rows.reverse();
    },
    topicMessages(topicId) {
      return pages<TopicMessage>(`/api/v1/topics/${topicId}/messages?order=asc&limit=100`, "messages");
    },
    async accountByEvm(evm) {
      const body = await getJson(`/api/v1/accounts/${evm}`);
      return typeof body?.account === "string" ? body.account : null;
    },
  };
}
