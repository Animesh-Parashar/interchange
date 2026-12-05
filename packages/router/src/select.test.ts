import { test } from "node:test";
import assert from "node:assert/strict";
import { entry, USDC } from "./fixtures.test-helpers.ts";
import {
  freshnessTerm,
  pickDistinctTeams,
  reliabilityTerm,
  routeDecision,
  selectCategory,
  usdcToTinybar,
  type SelectContext,
} from "./select.ts";
import { Decision } from "@ix/shared";

const now = new Date("2026-12-05T12:00:00.000Z");
const ctx = (over: Partial<SelectContext> = {}): SelectContext => ({
  balances: { hbar: 100_000_000_000n, tokens: { [USDC]: 20_000_000n }, at: now.toISOString() },
  hbarUsd: 0.05,
  usdcToken: USDC,
  now,
  ...over,
});

test("reliability is a smoothed pass rate; an unprobed seller starts at one half", () => {
  assert.equal(reliabilityTerm({ probes: 0, success: 0 }), 0.5);
  assert.equal(reliabilityTerm({ probes: 8, success: 1 }), 0.9);
  assert.equal(reliabilityTerm({ probes: 8, success: 0 }), 0.1);
});

test("freshness halves every six hours and is zero without a passing check", () => {
  assert.equal(freshnessTerm(now.toISOString(), now), 1);
  assert.equal(freshnessTerm("2026-12-05T06:00:00.000Z", now), 0.5);
  assert.equal(freshnessTerm(null, now), 0);
});

test("score = 0.5 R + 0.3 P + 0.2 F, best first", () => {
  const cheapFlaky = entry("cheap", "price-signal", { price: "1000000", probes: 8, success: 0.5 });
  const pricySolid = entry("pricy", "price-signal", { price: "2000000", probes: 8, success: 1 });
  const sel = selectCategory([cheapFlaky, pricySolid, entry("risk1", "risk")], "price-signal", ctx());
  assert.deepEqual(sel.candidates.map((c) => c.ens), ["pricy.interchange.eth", "cheap.interchange.eth"]);
  const [pricy, cheap] = sel.candidates;
  // pricy: R 0.9, P 0.5, F 1 -> 0.45 + 0.15 + 0.2
  assert.equal(pricy!.score, 0.8);
  // cheap: R 0.5, P 1, F 1 -> 0.25 + 0.3 + 0.2
  assert.equal(cheap!.score, 0.75);
});

test("USDC sellers are priced in tinybar at the HBAR/USD rate", () => {
  // 0.01 USDC at $0.05/HBAR = 0.2 HBAR
  assert.equal(usdcToTinybar(10_000n, 0.05), 20_000_000n);
  const sel = selectCategory([entry("u", "risk", { asset: USDC, price: "10000" })], "risk", ctx());
  assert.equal(sel.candidates[0]!.costTinybar, 20_000_000n);
});

test("exclusions carry reasons: pruned, no USDC balance, unsupported asset, cap, no rate", () => {
  const entries = [
    entry("gone", "risk", { status: "pruned" }),
    entry("usdc", "risk", { asset: USDC, price: "10000" }),
    entry("musd", "risk", { asset: "0.0.11689432" }),
    entry("dear", "risk", { price: "500000000" }),
  ];
  const sel = selectCategory(entries, "risk", ctx({ balances: { hbar: 10n ** 12n, tokens: {}, at: "" }, perCallCap: { HBAR: 100_000_000n, [USDC]: 100_000n } }));
  assert.equal(sel.candidates.length, 0);
  const why = Object.fromEntries(sel.excluded.map((x) => [x.ens.split(".")[0], x.reason]));
  assert.equal(why.gone, "pruned");
  assert.equal(why.usdc, "no USDC balance");
  assert.match(why.musd!, /unsupported asset/);
  assert.match(why.dear!, /per-call cap/);
  const noRate = selectCategory([entries[1]!], "risk", ctx({ hbarUsd: null }));
  assert.match(noRate.excluded[0]!.reason, /rate/);
});

test("the three parts come from three different teams", () => {
  const a = entry("a", "price-signal", { team: "t1" });
  const a2 = entry("a2", "price-signal", { team: "t2", probes: 8, success: 0.5 });
  const b = entry("b", "risk", { team: "t1" });
  const c = entry("c", "pool-health", { team: "t3" });
  const all = [a, a2, b, c];
  const sels = (["price-signal", "risk", "pool-health"] as const).map((k) => selectCategory(all, k, ctx()));
  const picks = pickDistinctTeams(sels)!;
  assert.deepEqual(picks.map((p) => p.ens.split(".")[0]), ["a2", "b", "c"]);
  const oneTeam = [entry("x", "price-signal", { team: "t1" }), entry("y", "risk", { team: "t1" })];
  const same = (["price-signal", "risk"] as const).map((k) => selectCategory(oneTeam, k, ctx()));
  assert.equal(pickDistinctTeams(same), null);
});

test("ROUTE decisions match the shared schema", () => {
  const sel = selectCategory([entry("a", "risk"), entry("b", "risk", { status: "pruned" })], "risk", ctx());
  const d = routeDecision("ord_1", sel, sel.candidates[0]!, "best", now);
  assert.equal(Decision.parse(d).type, "ROUTE");
  assert.equal(d.chosen, "a.interchange.eth");
  assert.match(d.reason, /skipped b: pruned/);
});
