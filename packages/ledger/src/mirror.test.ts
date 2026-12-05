import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeMessage, ledgerMirror } from "./mirror.ts";

function routes(table: Record<string, unknown>) {
  const urls: string[] = [];
  const f = (async (u: string | URL | Request) => {
    const url = String(u);
    urls.push(url);
    const path = url.replace("https://m.example", "");
    if (!(path in table)) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(table[path]), { status: 200 });
  }) as typeof fetch;
  return { f, urls };
}

test("follows pagination, returns transactions oldest first and decodes base64 messages", async () => {
  const { f, urls } = routes({
    "/api/v1/transactions?account.id=0.0.1&order=desc&limit=100": { transactions: [{ transaction_id: "b" }], links: { next: "/api/v1/transactions?page=2" } },
    "/api/v1/transactions?page=2": { transactions: [{ transaction_id: "a" }], links: { next: null } },
    "/api/v1/topics/0.0.9/messages?order=asc&limit=100": {
      messages: [{ sequence_number: 1, consensus_timestamp: "1.1", message: Buffer.from('{"v":1}').toString("base64") }],
      links: { next: null },
    },
    "/api/v1/accounts/0xabc": { account: "0.0.77" },
  });
  const m = ledgerMirror("https://m.example/", f);
  assert.deepEqual((await m.accountTransactions("0.0.1")).map((t) => t.transaction_id), ["a", "b"]);
  const msgs = await m.topicMessages("0.0.9");
  assert.equal(decodeMessage(msgs[0]!), '{"v":1}');
  assert.equal(await m.accountByEvm("0xabc"), "0.0.77");
  assert.equal(await m.accountByEvm("0xdef"), null);
  assert.equal(urls.length, 5);
});
