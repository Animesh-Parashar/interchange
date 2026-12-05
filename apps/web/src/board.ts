import {
  $, DECISION_TOPIC, ago, api, chrome, ensApp, esc, etherscanAddress, fmt, hashscanAccount, hashscanTs, linkTxs,
  loadTokens, mirror, symbolOf,
} from "./common.ts";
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

function renderTiles(l: LedgerResponse) {
  const teams = upstreamTeams(l);
  const tile = (k: string, v: string, n: string) => `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div><div class="n">${n}</div></div>`;
  $("#tiles").innerHTML = [
    tile("Outside revenue", money(l.summary.revenueOutside, { skipZero: true, sep: "<br>" }), "paid by buyers who are not us and not arranged by us"),
    tile("Outside payers", String(l.summary.outsideCounterparties), "distinct outside accounts that paid"),
    tile("Upstream teams paid", String(teams.size), `${l.summary.upstreamSellersPaid} seller accounts, grouped by team in the catalogue`),
    tile("Net", money(l.summary.net, { sep: "<br>" }), "revenue − costs − losses − refunds − network fees"),
  ].join("");
  $("#asof").innerHTML =
    `Account <a href="${hashscanAccount(l.account)}" target="_blank" rel="noopener" class="mono">${esc(l.account)}</a>, ` +
    `${l.summary.lines} ledger lines, ${l.summary.matched} matched on chain, ${l.summary.mismatches} mismatches. As of ${new Date(l.asOf).toLocaleString()}.`;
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
  ${s.pending} pending, ${s.mismatches} mismatches.</p>`;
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

// ---------- refresh loop ----------

async function refreshFast() {
  try {
    const [cat, tape] = await Promise.all([api<CatalogueResponse>("/catalogue"), api<{ entries: TapeEntry[] }>("/tape")]);
    await loadTokens([...cat.sellers.map((s) => s.asset), ...tape.entries.map((t) => t.asset)]);
    renderCatalogue(cat);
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
