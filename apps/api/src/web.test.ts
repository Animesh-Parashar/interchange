import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { webHandler } from "./web.ts";

function site() {
  const dir = mkdtempSync(join(tmpdir(), "ix-web-"));
  mkdirSync(join(dir, "pay"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<h1>board</h1>");
  writeFileSync(join(dir, "pay", "index.html"), "<h1>pay</h1>");
  writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
  return dir;
}

test("web pages are served at /, /pay and /assets, JSON index stays at /api", async () => {
  const app = createApp({ sellers: () => [], tape: () => [], web: webHandler(site()) });

  const home = await app.request("/", { headers: { accept: "text/html" } });
  assert.equal(await home.text(), "<h1>board</h1>");
  assert.match(home.headers.get("content-type") ?? "", /text\/html/);

  for (const p of ["/pay", "/pay/"]) assert.equal(await (await app.request(p)).text(), "<h1>pay</h1>");

  const js = await app.request("/assets/app.js");
  assert.match(js.headers.get("cache-control") ?? "", /immutable/);

  const api = await app.request("/api");
  assert.equal(((await api.json()) as { name: string }).name, "Interchange");
  const json = await app.request("/", { headers: { accept: "application/json" } });
  assert.equal(((await json.json()) as { name: string }).name, "Interchange");

  assert.equal((await app.request("/catalogue")).status, 200);
  assert.equal((await app.request("/nope")).status, 404);
  assert.equal((await app.request("/..%2f..%2fetc%2fpasswd")).status, 404);
});

test("without a build the index is JSON", async () => {
  assert.equal(webHandler(join(tmpdir(), "ix-no-such-dir")), undefined);
  const app = createApp({ sellers: () => [], tape: () => [] });
  const res = await app.request("/", { headers: { accept: "text/html" } });
  assert.equal(((await res.json()) as { name: string }).name, "Interchange");
});
