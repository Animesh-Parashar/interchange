import { test } from "node:test";
import assert from "node:assert/strict";
import { mirrorClient, toMirrorTxId } from "./mirror.ts";

test("tx id to mirror form pads nanos", () => {
  assert.equal(toMirrorTxId("0.0.7162784@1796486340.5"), "0.0.7162784-1796486340-000000005");
  assert.throws(() => toMirrorTxId("nope"));
});

const tx = (over: Record<string, unknown> = {}) => ({
  transactions: [
    {
      nonce: 0,
      scheduled: false,
      result: "SUCCESS",
      consensus_timestamp: "1796486342.1",
      transfers: [
        { account: "0.0.999", amount: -1000000 },
        { account: "0.0.111", amount: 1000000 },
      ],
      ...over,
    },
  ],
});
const expect = { payTo: "0.0.111", asset: "0.0.0", amount: "1000000" };

function mockFetch(status: number, body?: unknown) {
  const urls: string[] = [];
  const f = (async (u: string | URL | Request) => {
    urls.push(String(u));
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { f, urls };
}

test("settled when the payTo is credited the exact amount", async () => {
  const m = mockFetch(200, tx());
  const s = await mirrorClient("https://mirror.test/", m.f).settlement("0.0.7162784@1796486340.000000001", expect);
  assert.deepEqual(s, { state: "settled", consensusTimestamp: "1796486342.1" });
  assert.equal(m.urls[0], "https://mirror.test/api/v1/transactions/0.0.7162784-1796486340-000000001");
});

test("pending on 404, failed on a non-SUCCESS result, mismatch on a wrong credit", async () => {
  const id = "0.0.1@1.1";
  assert.equal((await mirrorClient("https://m", mockFetch(404).f).settlement(id, expect)).state, "pending");
  assert.equal((await mirrorClient("https://m", mockFetch(200, tx({ result: "INVALID_SIGNATURE" })).f).settlement(id, expect)).state, "failed");
  assert.equal((await mirrorClient("https://m", mockFetch(200, tx()).f).settlement(id, { ...expect, amount: "5" })).state, "mismatch");
});
