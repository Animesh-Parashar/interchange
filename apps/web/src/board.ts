import {
  $, DECISION_TOPIC, ago, api, chrome, countUp, ensApp, esc, etherscanAddress, fmt, hashscanAccount, hashscanTs, linkTxs,
  loadTokens, mirror, symbolOf,
} from "./common.ts";
import { renderGraph } from "./graph.ts";
import type { CatalogueResponse, CatalogueSeller, LedgerResponse, Money, TapeEntry } from "./types.ts";

chrome("board");

let sellers: CatalogueSeller[] = [];
let ledger: LedgerResponse | undefined;

const byAccount = () => {
  const m = new Map<string, CatalogueSeller[]>();
  for (const s of sellers) m.set(s.payTo, [...(m.get(s.payTo) ?? []), s]);
  return m;
};

/** "0.5 HBAR · 0 USDC" for a per-asset money map. */
function money(m: Money | undefined, opts: { skipZero?: boolean; sep?: string } = {}): string {
  if (!m) return "—";
  const parts = Object.entries(m)
    .filter(([, v]) => !opts.skipZero || BigInt(v.amount) !== 0n)
    .map(([asset, v]) => esc(fmt(v.amount, asset)));
  return parts.length ? parts.join(opts.sep ?? " · ") : "0";
}

// ---------- catalogue ----------

function reliability(s: CatalogueSeller) {
  const r = s.reliability;
  if (!r.probes) return `<span class="muted">no probes yet</span>`;
  return `${Math.round(r.success * 100)}% <span class="muted">of ${r.probes}</span>`;
}

function renderCatalogue(c: CatalogueResponse) {
  sellers = c.sellers;
  const live = c.sellers.filter((s) => s.status === "live").length;
  $("#cat-sub").innerHTML =
    `${c.count} sellers from ${new Set(c.sellers.map((s) => s.team ?? s.payTo)).size} teams; ${c.onEns} read from ENS, ${live} live. ` +
    `Reliability is passing probes over probes sent. Catalogue refreshed ${c.refreshedAt ? ago(c.refreshedAt) : "—"}.`;
  const rows = [...c.sellers]
    .sort((a, b) => a.category.localeCompare(b.category) || a.ens.localeCompare(b.ens))
    .map((s) => {
      const src =
        s.source.kind === "ens"
          ? `<a href="${ensApp(s.ens)}" target="_blank" rel="noopener">ENS</a>` +
            (s.source.resolver ? ` · <a href="${etherscanAddress(s.source.resolver)}" target="_blank" rel="noopener">resolver</a>` : "")
          : `<span class="muted" title="${esc(s.source.reason)}">seed list</span>`;
      return `<tr>
        <td><a href="${ensApp(s.ens)}" target="_blank" rel="noopener" class="mono">${esc(s.ens)}</a><div class="small muted">${esc(s.name)}</div></td>
        <td><span class="chip">${esc(s.category)}</span><div class="small muted" title="${esc(s.categoryReason)}">${esc(s.categoryReason ?? "")}</div></td>
        <td class="num">${esc(fmt(s.price, s.asset))}</td>
        <td class="mono small">${esc(s.asset === "HBAR" ? "HBAR" : `${symbolOf(s.asset)} ${s.asset}`)}</td>
        <td class="num">${reliability(s)}</td>
        <td><span class="chip ${esc(s.status)}">${esc(s.status)}</span>${s.probe?.lastReason ? `<div class="small muted">${esc(s.probe.lastReason)}</div>` : ""}</td>
        <td class="small">${src}</td>
        <td class="small"><a href="${hashscanAccount(s.payTo)}" target="_blank" rel="noopener" class="mono">${esc(s.payTo)}</a></td>
      </tr>`;
    });
  $("#catalogue").innerHTML = `<table>
    <thead><tr><th>ENS name</th><th>Category</th><th class="num">Price</th><th>Asset</th><th class="num">Reliability</th><th>Status</th><th>Record</th><th>Pays to</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table>`;
}

// ---------- counters and books ----------

function upstreamTeams(l: LedgerResponse) {
  const acc = byAccount();
  const teams = new Set<string>();
  for (const a of l.counterparties.upstreamSellers) {
    const ss = acc.get(a);
    teams.add(ss?.[0]?.team ?? `account ${a}`);
  }
  return teams;
}

const val = (m: Money | undefined, asset: string) => Number(m?.[asset]?.value ?? 0);
const USDC = "0.0.429274";
const SETUP_KINDS = new Set(["tokenassociate", "consensuscreatetopic", "cryptocreateaccount"]);
const feeOf = (l: LedgerResponse, pred: (k: string) => boolean) =>
  (l.other ?? []).filter((o) => pred(o.kind)).reduce((t, o) => t + Number(o.fee) / 1e8, 0);

let tilesDrawn = false;
function renderTiles(l: LedgerResponse) {
  const teams = upstreamTeams(l);
  const s = l.summary;
  const setup = feeOf(l, (k) => SETUP_KINDS.has(k));
  const tile = (id: string, k: string, n: string) => `<div class="tile"><div class="k">${k}</div><div class="v" id="${id}">0</div><div class="n">${n}</div></div>`;
  $("#tiles").innerHTML = [
    tile("t-rev", "Outside revenue", "paid by buyers who are not us and not arranged by us"),
    tile("t-payers", "Outside payers", "distinct outside accounts that paid"),
    tile("t-teams", "Upstream teams paid", `${s.upstreamSellersPaid} seller accounts, grouped by team in the catalogue`),
    tile("t-net", "Net", `revenue − costs − losses − fees. ${setup.toFixed(2)} HBAR of it is one-time setup.`),
  ].join("");
  const hbar = (dp: number) => (n: number) => `${n.toFixed(dp)}<small>HBAR</small>`;
  const ms = tilesDrawn ? 1 : 1100;
  countUp($("#t-rev"), val(s.revenueOutside, "HBAR"), hbar(2), ms);
  countUp($("#t-payers"), s.outsideCounterparties, (n) => String(Math.round(n)), ms);
  countUp($("#t-teams"), teams.size, (n) => String(Math.round(n)), ms);
  const usdcNet = val(s.net, USDC);
  countUp($("#t-net"), val(s.net, "HBAR"), (n) => hbar(4)(n) + (usdcNet ? `<br><span style="font-size:.6em">${usdcNet.toFixed(2)}<small>USDC</small></span>` : ""), ms);
  $("#t-net").classList.toggle("neg", val(s.net, "HBAR") < 0);
  tilesDrawn = true;
  $("#asof").innerHTML =
    `Account <a href="${hashscanAccount(l.account)}" target="_blank" rel="noopener" class="mono">${esc(l.account)}</a>, ` +
    `${s.lines} ledger lines, ${s.matched} matched on chain, ${s.mismatches} mismatches. As of ${new Date(l.asOf).toLocaleString()}.`;
}

/** Where the HBAR went, as one bar: setup, swap gas, HCS writes, sellers, losses. */
function renderWhy(l: LedgerResponse): string {
  const s = l.summary;
  const setup = feeOf(l, (k) => SETUP_KINDS.has(k));
  const swaps = feeOf(l, (k) => k === "swap");
  const hcs = val(s.feeBreakdown?.hcsMessages, "HBAR");
  const otherFees = Math.max(0, val(s.fees, "HBAR") - setup - swaps - hcs);
  const parts = [
    { k: "One-time setup: accounts, topics, token association", v: setup, c: "#5b636f" },
    { k: "Paid to sellers", v: val(s.costs, "HBAR"), c: "#c6ff3d" },
    { k: "Swap gas (treasury)", v: swaps, c: "#7aa2ff" },
    { k: "HCS writes (ledger and decisions)", v: hcs, c: "#34d399" },
    { k: "Losses (seller paid, buyer not charged)", v: val(s.losses, "HBAR"), c: "#f87171" },
    { k: "Other network fees", v: otherFees, c: "#fbbf24" },
  ].filter((p) => p.v > 0.00001);
  const total = parts.reduce((t, p) => t + p.v, 0) || 1;
  const own = val(s.ownTestVolume, "HBAR");
  const usdcCost = val(s.costs, USDC);
  return `<div class="why">
    <h3>Where the HBAR went</h3>
    <div class="small muted">Spend so far: ${total.toFixed(4)} HBAR${usdcCost ? ` and ${usdcCost.toFixed(2)} USDC to sellers` : ""}.</div>
    <div class="bar">${parts.map((p, i) => `<span title="${esc(p.k)}" style="width:${(p.v / total) * 100}%;background:${p.c};animation-delay:${i * 120}ms"></span>`).join("")}</div>
    <div class="keys">${parts.map((p) => `<i style="background:${p.c}"></i><span>${esc(p.k)}</span><span class="v">${p.v.toFixed(4)}</span>`).join("")}</div>
    <p class="small muted" style="margin:14px 0 0">Buyers have paid ${own.toFixed(4)} HBAR so far, all from our own test wallet, so it is shown as volume and not counted as revenue.
    Net turns positive only with outside buyers; the largest item is setup, paid once.</p>
  </div>`;
}

function renderBooks(l: LedgerResponse) {
  const s = l.summary;
  const row = (k: string, v: string, title = "") => `<dt title="${esc(title)}">${k}</dt><dd>${esc(v)}</dd>`;
  $("#books").innerHTML = `<dl class="books">
    <div class="grp">Revenue (counts toward net)</div>
    ${row("Outside payers", money(s.revenueOutside))}
    ${row("Arranged payers", money(s.revenueArranged), "purchases Interchange asked someone to make")}
    <div class="grp">Not revenue</div>
    ${row("Own-test volume", money(s.ownTestVolume), "our own test wallets; never counted as revenue")}
    <div class="grp">Spend</div>
    ${row("Paid to sellers", money(s.costs))}
    ${row("Losses", money(s.losses), "a seller was paid but the buyer could not be charged")}
    ${row("Refunds", money(s.refunds))}
    ${row("Network fees", money(s.fees), "fees paid by the router's own account")}
    <div class="grp">Result</div>
    ${row("Net", money(s.net))}
  </dl>
  <p class="small muted" style="margin:12px 0 0">Payers are labelled <span class="chip outside">outside</span>,
  <span class="chip arranged">arranged</span> (a purchase we asked someone to make) or <span class="chip own-test">own-test</span>.
  Own-test payments are shown as volume and never counted as revenue. ${s.matched} of ${s.lines} lines matched,
  ${s.pending} pending, ${s.mismatches} mismatches.</p>${renderWhy(l)}`;
}

// ---------- tape ----------

interface Row { ts: string; side: "sell" | "buy"; kind: string; who: string; amount: string; asset: string; label?: string; orderId: string; link: string }

function renderTape(l: LedgerResponse | undefined, live: TapeEntry[]) {
  const acc = byAccount();
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const x of l?.lines ?? []) {
    seen.add(x.txId);
    const sellerNames = acc.get(x.counterparty)?.map((s) => s.ens) ?? [];
    const who =
      x.type === "REV"
        ? `<a class="mono" href="${hashscanAccount(x.counterparty)}" target="_blank" rel="noopener">${esc(x.counterparty)}</a>`
        : `<a class="mono" href="${hashscanAccount(x.counterparty)}" target="_blank" rel="noopener">${esc(x.counterparty)}</a>` +
          (sellerNames.length ? `<div class="small muted">${sellerNames.map(esc).join(" / ")}</div>` : "");
    rows.push({
      ts: x.ts,
      side: x.type === "REV" ? "sell" : "buy",
      kind: x.type === "REV" || x.type === "COST" ? "FILL" : x.type,
      who,
      amount: x.amount,
      asset: x.asset,
      label: x.type === "REV" ? x.label : undefined,
      orderId: x.orderId,
      link: x.hashscan
        ? `<a href="${esc(x.hashscan)}" target="_blank" rel="noopener">transfer</a>` + (x.hcsMessage ? ` · <a href="${esc(x.hcsMessage)}" target="_blank" rel="noopener">HCS line</a>` : "")
        : `<span data-tx="${esc(x.txId)}"></span>`,
    });
  }
  for (const t of live) {
    if (t.txId && seen.has(t.txId)) continue;
    rows.push({
      ts: t.ts,
      side: t.side,
      kind: t.kind,
      who: t.ens ? `<span class="mono">${esc(t.ens)}</span>` : "",
      amount: t.amount,
      asset: t.asset,
      label: t.label,
      orderId: t.orderId,
      link: t.txId ? `<span data-tx="${esc(t.txId)}">${esc(t.txId)}</span> <span class="chip">not yet on HCS</span>` : "",
    });
  }
  rows.sort((a, b) => b.ts.localeCompare(a.ts));
  if (!rows.length) {
    $("#tape").innerHTML = `<p class="pad muted">${l ? "No fills yet." : "Loading the ledger topic…"}</p>`;
    return;
  }
  $("#tape").innerHTML = `<table>
    <thead><tr><th>When</th><th>Side</th><th>Kind</th><th>Counterparty</th><th class="num">Amount</th><th>Payer label</th><th>Order</th><th>HashScan</th></tr></thead>
    <tbody>${rows
      .map(
        (r) => `<tr>
      <td class="small when" title="${esc(r.ts)}">${esc(new Date(r.ts).toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" }))}</td>
      <td class="when">${r.side === "sell" ? "sell · buyer paid us" : "buy · we paid seller"}</td>
      <td><span class="chip ${r.kind === "FAIL" ? "bad" : "ok"}">${esc(r.kind)}</span></td>
      <td>${r.who}</td>
      <td class="num">${esc(fmt(r.amount, r.asset))}</td>
      <td>${r.label ? `<span class="chip ${esc(r.label)}">${esc(r.label)}</span>` : ""}</td>
      <td class="mono small" title="${esc(r.orderId)}">${esc(r.orderId.length > 22 ? r.orderId.slice(0, 22) + "…" : r.orderId)}</td>
      <td class="small">${r.link}</td></tr>`,
      )
      .join("")}</tbody></table>`;
  linkTxs($("#tape"));
}

// ---------- decisions ----------

interface TopicMessage { consensus_timestamp: string; message: string; chunk_info?: { initial_transaction_id: { account_id: string; transaction_valid_start: string }; number: number; total: number } }
interface Decision { type: string; orderId: string; chosen: string | null; reason: string; ts: string; candidates: { ens: string; score: number }[] }

const b64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

async function loadDecisions(): Promise<{ d: Decision; consensus: string }[]> {
  const r = await mirror<{ messages: TopicMessage[] }>(`/api/v1/topics/${DECISION_TOPIC}/messages?limit=100&order=desc`);
  // Reassemble chunked messages by their initial transaction id.
  const groups = new Map<string, TopicMessage[]>();
  for (const m of r.messages) {
    const ci = m.chunk_info;
    const key = ci && ci.total > 1 ? `${ci.initial_transaction_id.account_id}@${ci.initial_transaction_id.transaction_valid_start}` : m.consensus_timestamp;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const out: { d: Decision; consensus: string }[] = [];
  for (const parts of groups.values()) {
    const total = parts[0]!.chunk_info?.total ?? 1;
    if (parts.length < total) continue;
    parts.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
    try {
      const d = JSON.parse(parts.map((p) => b64(p.message)).join("")) as Decision;
      if (d && typeof d.type === "string") out.push({ d, consensus: parts[0]!.consensus_timestamp });
    } catch {
      /* not a decision */
    }
  }
  return out.sort((a, b) => b.consensus.localeCompare(a.consensus)).slice(0, 25);
}

function renderDecisions(list: { d: Decision; consensus: string }[]) {
  if (!list.length) {
    $("#decisions").innerHTML = `<p class="muted">No decisions on the topic yet.</p>`;
    return;
  }
  $("#decisions").innerHTML = list
    .map(
      ({ d, consensus }) => `<div class="decision">
      <div class="meta"><span class="chip">${esc(d.type)}</span>
        ${d.chosen ? `<span>chose <span class="mono">${esc(d.chosen)}</span></span>` : ""}
        <span>${d.candidates?.length ?? 0} candidates</span>
        <span class="mono" title="order id">${esc(d.orderId)}</span>
        <a href="${hashscanTs(consensus)}" target="_blank" rel="noopener">${esc(ago(Number(consensus.split(".")[0]) * 1000))}</a></div>
      <div class="reason">${esc(d.reason)}</div></div>`,
    )
    .join("");
}

// ---------- graph and ticker ----------

let graphKey = "";
function drawGraph() {
  const paid = new Set(ledger?.counterparties.upstreamSellers ?? []);
  const key = sellers.map((s) => s.ens).join() + "|" + [...paid].join();
  if (!sellers.length || key === graphKey) return;
  graphKey = key;
  renderGraph(sellers, paid);
  const teams = new Set(sellers.map((s) => s.team ?? s.payTo));
  $("#hs-sellers").textContent = String(sellers.filter((s) => s.source.kind === "ens").length);
  $("#hs-teams").textContent = String(teams.size);
  if (ledger) {
    $("#hs-paid").textContent = String(upstreamTeams(ledger).size);
    $("#hs-lines").textContent = `${ledger.summary.matched}/${ledger.summary.lines}`;
  }
}

function renderTicker(l: LedgerResponse) {
  const acc = byAccount();
  const items = [...l.lines]
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .slice(0, 24)
    .map((x) => {
      const ens = acc.get(x.counterparty)?.[0]?.ens.replace(/\.interchange\.eth$/, "");
      const amt = esc(fmt(x.amount, x.asset));
      if (x.type === "REV") return `<span class="it"><b>SELL</b> ${esc(x.counterparty)} <span class="up">+${amt}</span> · ${esc(x.label)}</span>`;
      return `<span class="it"><b>${esc(x.type === "COST" ? "BUY" : x.type)}</b> ${esc(ens ?? x.counterparty)} <span class="dn">−${amt}</span></span>`;
    });
  if (!items.length) return;
  const track = $("#ticker-track");
  const html = items.join("") + items.join("");
  if (track.innerHTML === html) return;
  track.innerHTML = html;
  track.style.setProperty("--dur", `${Math.max(30, items.length * 4)}s`);
}

// ---------- refresh loop ----------

async function refreshFast() {
  try {
    const [cat, tape] = await Promise.all([api<CatalogueResponse>("/catalogue"), api<{ entries: TapeEntry[] }>("/tape")]);
    await loadTokens([...cat.sellers.map((s) => s.asset), ...tape.entries.map((t) => t.asset)]);
    renderCatalogue(cat);
    drawGraph();
    renderTape(ledger, tape.entries);
  } catch (e) {
    $("#cat-sub").innerHTML = `<span class="err">Could not load the catalogue: ${esc((e as Error).message)}. The free instance may be waking up; retrying.</span>`;
  }
  renderDecisions(await loadDecisions().catch(() => []));
}

async function refreshLedger() {
  try {
    const l = await api<LedgerResponse>("/ledger");
    await loadTokens(Object.keys(l.summary.net).concat(l.lines.map((x) => x.asset)));
    ledger = l;
    renderTiles(l);
    renderBooks(l);
    drawGraph();
    renderTicker(l);
    const tape = await api<{ entries: TapeEntry[] }>("/tape").catch(() => ({ entries: [] }));
    renderTape(l, tape.entries);
  } catch (e) {
    $("#asof").innerHTML = `<span class="err">Could not rebuild the books: ${esc((e as Error).message)}. Retrying.</span>`;
  }
}

await refreshFast();
await refreshLedger();
setInterval(refreshFast, 20_000);
setInterval(refreshLedger, 60_000);
