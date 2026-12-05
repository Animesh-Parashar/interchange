import "./polyfill.ts";
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PAYMENT_IDENTIFIER, appendPaymentIdentifierToExtensions, generatePaymentId } from "@x402/extensions/payment-identifier";
import { $, api, chrome, esc, fmt, hashscanAccount, linkTxs, loadTokens, mirror } from "./common.ts";
import type { CatalogueResponse, CatalogueSeller, TapeEntry } from "./types.ts";

chrome("pay");

const NETWORK = "hedera:testnet" as const;
let sellers: CatalogueSeller[] = [];
let quoted: PaymentRequirements | undefined;
let accountOk = false;

const product = () => (document.querySelector<HTMLInputElement>('input[name="product"]:checked')?.value ?? "pack") as "pack" | "buy";

function request(): { url: string; init: RequestInit; label: string } {
  if (product() === "buy") {
    const ens = $<HTMLSelectElement>("#seller").value;
    return { url: `/buy/${encodeURIComponent(ens)}`, init: { method: "GET" }, label: ens };
  }
  const pool = $<HTMLInputElement>("#pool").value.trim();
  const body = JSON.stringify({ pair: "HBAR-USDC", ...(pool ? { pool } : {}) });
  return { url: "/pack/pretrade", init: { method: "POST", headers: { "content-type": "application/json" }, body }, label: "pre-trade pack" };
}

function resetQuote() {
  quoted = undefined;
  $("#quote").innerHTML = "";
  updatePay();
}

function updatePay() {
  const btn = $<HTMLButtonElement>("#pay-btn");
  btn.disabled = !(quoted && accountOk);
  btn.textContent = quoted ? `Pay ${fmt(quoted.amount, "HBAR")}` : "Pay";
}

// ---------- step 1: product ----------

async function loadSellers() {
  try {
    const c = await api<CatalogueResponse>("/catalogue");
    sellers = c.sellers;
    await loadTokens(c.sellers.map((s) => s.asset));
    const buyable = c.sellers.filter((s) => s.status === "live" && s.asset === "HBAR").sort((a, b) => BigInt(a.price) < BigInt(b.price) ? -1 : 1);
    $<HTMLSelectElement>("#seller").innerHTML = buyable
      .map((s) => `<option value="${esc(s.ens)}">${esc(s.ens)} · ${esc(s.category)} · seller price ${esc(fmt(s.price, s.asset))}</option>`)
      .join("");
  } catch {
    /* the pack does not need the list */
  }
}

document.querySelectorAll<HTMLInputElement>('input[name="product"]').forEach((r) =>
  r.addEventListener("change", () => {
    $("#buy-pick").hidden = product() !== "buy";
    $("#pack-opts").hidden = product() !== "pack";
    resetQuote();
  }),
);
$("#seller").addEventListener("change", resetQuote);
$("#pool").addEventListener("input", resetQuote);

// ---------- step 2: quote ----------

$("#quote-btn").addEventListener("click", async () => {
  const out = $("#quote");
  const btn = $<HTMLButtonElement>("#quote-btn");
  btn.disabled = true;
  out.innerHTML = `<span class="muted">Asking for a price… (the parts are planned from live probes; this can take a few seconds)</span>`;
  try {
    const { url, init } = request();
    const res = await fetch(url, init);
    if (res.status !== 402) {
      const text = await res.text();
      out.innerHTML = `<span class="err">Expected HTTP 402, got ${res.status}: ${esc(text.slice(0, 400))}</span>`;
      quoted = undefined;
      return;
    }
    const header = res.headers.get("PAYMENT-REQUIRED");
    if (!header) throw new Error("402 without a PAYMENT-REQUIRED header");
    const required = decodePaymentRequiredHeader(header);
    const hbar = required.accepts.find((a) => a.network === NETWORK && a.asset === "0.0.0");
    if (!hbar) throw new Error("no HBAR payment option offered for this request");
    quoted = hbar;
    const feePayer = String((hbar.extra as { feePayer?: string } | undefined)?.feePayer ?? "");
    out.innerHTML = `<div class="panel pad" style="max-width:720px">
      <div style="font-size:20px;font-weight:650">${esc(fmt(hbar.amount, "HBAR"))}</div>
      <div class="small muted">${esc(required.resource?.description ?? "")}</div>
      <table style="margin-top:8px"><tbody>
        <tr><td class="muted">HTTP status</td><td>402 Payment Required (x402 v${required.x402Version})</td></tr>
        <tr><td class="muted">Pay to</td><td><a class="mono" href="${hashscanAccount(hbar.payTo)}" target="_blank" rel="noopener">${esc(hbar.payTo)}</a> (Interchange)</td></tr>
        <tr><td class="muted">Network fee paid by</td><td><a class="mono" href="${hashscanAccount(feePayer)}" target="_blank" rel="noopener">${esc(feePayer)}</a> (facilitator)</td></tr>
        <tr><td class="muted">Scheme</td><td>${esc(hbar.scheme)} on ${esc(hbar.network)}</td></tr>
        <tr><td class="muted">Quote valid for</td><td>${esc(hbar.maxTimeoutSeconds)} s; pay within about two minutes or ask again</td></tr>
      </tbody></table></div>`;
  } catch (e) {
    quoted = undefined;
    out.innerHTML = `<span class="err">${esc((e as Error).message)}</span>`;
  } finally {
    btn.disabled = false;
    updatePay();
  }
});

// ---------- step 3: key ----------

function parseKey(): PrivateKey | undefined {
  const raw = $<HTMLInputElement>("#key").value.trim().replace(/^0x/, "");
  if (!raw) return undefined;
  return PrivateKey.fromStringECDSA(raw);
}

let checked = "";
async function checkAccount() {
  const out = $("#acct-status");
  const id = $<HTMLInputElement>("#acct").value.trim();
  // Re-check only when the account or key changed (a blur fires "change" again).
  const now = `${id}|${$<HTMLInputElement>("#key").value.trim()}`;
  if (now === checked) return;
  checked = now;
  accountOk = false;
  updatePay();
  if (!id || !$<HTMLInputElement>("#key").value.trim()) {
    out.innerHTML = "";
    return;
  }
  if (!/^0\.0\.\d+$/.test(id)) {
    out.innerHTML = `<span class="err">Account id looks like 0.0.12345.</span>`;
    return;
  }
  let key: PrivateKey | undefined;
  try {
    key = parseKey();
  } catch {
    out.innerHTML = `<span class="err">That is not an ECDSA (secp256k1) private key in hex.</span>`;
    return;
  }
  out.innerHTML = `<span class="muted">Checking ${esc(id)} on the testnet mirror node…</span>`;
  try {
    const a = await mirror<{ balance: { balance: number }; key: { _type: string; key: string } | null }>(`/api/v1/accounts/${id}`);
    const pub = key!.publicKey.toStringRaw().toLowerCase();
    const matches = a.key?.key?.toLowerCase().endsWith(pub);
    if (!matches) {
      out.innerHTML = `<span class="err">This key is not the key of testnet account ${esc(id)}.</span>`;
      return;
    }
    out.innerHTML = `Testnet account <a class="mono" href="${hashscanAccount(id)}" target="_blank" rel="noopener">${esc(id)}</a>,
      balance ${esc(fmt(BigInt(a.balance.balance), "HBAR"))}. Key matches the account.`;
    accountOk = checked === now;
  } catch {
    out.innerHTML = `<span class="err">Account ${esc(id)} was not found on Hedera testnet.</span>`;
  } finally {
    updatePay();
  }
}
$("#acct").addEventListener("change", checkAccount);
$("#key").addEventListener("change", checkAccount);

// ---------- step 4: pay ----------

interface PackPart { category: string; seller: string; name?: string; txId: string | null; amount: string; asset: string; latencyMs?: number; substitute?: boolean; body?: unknown }
interface PackResult {
  orderId: string;
  quote: { amount: string; asset: string };
  cost: { planned: string; paid: string; asset: string };
  margin: { bps: number; amount: string; asset: string };
  parts: PackPart[];
  decisions?: { type: string; reason: string; chosen: string | null }[];
}
interface BuyResult { seller: string; body: unknown; upstream: { txId?: string; amount: string; asset: string; payTo?: string; latencyMs?: number } }

$("#pay-btn").addEventListener("click", async () => {
  if (!quoted) return;
  const status = $("#pay-status");
  const btn = $<HTMLButtonElement>("#pay-btn");
  btn.disabled = true;
  $("#result").innerHTML = "";
  const started = performance.now();
  const paymentId = generatePaymentId();
  try {
    const account = $<HTMLInputElement>("#acct").value.trim();
    const signer = createClientHederaSigner(account, parseKey()!, { network: NETWORK });
    const cap = quoted.amount;
    const client = new x402Client()
      .register(NETWORK, new ExactHederaScheme(signer))
      // Pay in HBAR only, and never more than the price shown above.
      .setSpendControls({ maxAmountPerPayment: false, allowedAssets: [{ network: NETWORK, asset: "0.0.0", maxAmountPerPayment: cap }] })
      .registerPolicy((_v, reqs) => reqs.filter((r) => r.asset === "0.0.0" && r.extra?.assetTransferMethod !== "transferExecutor"))
      .registerExtension({
        key: PAYMENT_IDENTIFIER,
        enrichPaymentPayload: async (payload, required) => {
          const ext = structuredClone({ ...(required.extensions ?? {}), ...(payload.extensions ?? {}) });
          return { ...payload, extensions: appendPaymentIdentifierToExtensions(ext, paymentId) };
        },
      });
    status.innerHTML = `<span class="muted">Signing in your browser and sending… Interchange is buying the parts upstream; this usually takes 5–20 seconds.</span>`;
    const { url, init } = request();
    const res = await wrapFetchWithPayment(fetch, client)(url, init);
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    const txId = res.headers.get("X-Payment-Transaction") ?? undefined;
    const receipt = res.headers.get("PAYMENT-RESPONSE");
    const settled = receipt ? decodePaymentResponseHeader(receipt) : undefined;
    const settlementTx = txId ?? settled?.transaction;
    if (!res.ok) {
      const charged = res.headers.get("X-Payment-Charged");
      status.innerHTML = `<span class="err">HTTP ${res.status} after ${secs} s. ${charged === "false" || (body as { charged?: boolean })?.charged === false ? "You were not charged." : ""}</span>`;
      $("#result").innerHTML = `<h2>Response</h2><pre>${esc(JSON.stringify(body, null, 2))}</pre>`;
      return;
    }
    status.innerHTML = `<span style="color:var(--good)">Paid and delivered in ${secs} s.</span>`;
    renderResult(body as PackResult | BuyResult, settlementTx, settled?.payer ?? account, paymentId);
    quoted = undefined;
  } catch (e) {
    const msg = (e as Error).message;
    status.innerHTML = `<span class="err">${esc(msg)}${/spend|exceed|allowed/i.test(msg) ? " The price changed since your quote; get a new quote." : ""}</span>`;
  } finally {
    updatePay();
  }
});

const txCell = (tx?: string | null) => (tx ? `<span data-tx="${esc(tx)}">${esc(tx)}</span>` : `<span class="muted">none</span>`);

function sellerAccount(ens: string) {
  const s = sellers.find((x) => x.ens === ens);
  return s ? `<a class="mono" href="${hashscanAccount(s.payTo)}" target="_blank" rel="noopener">${esc(s.payTo)}</a>` : "";
}

function renderResult(body: PackResult | BuyResult, settlementTx: string | undefined, payer: string, paymentId: string) {
  const isPack = "parts" in body;
  const parts: PackPart[] = isPack
    ? body.parts
    : [{ category: sellers.find((s) => s.ens === body.seller)?.category ?? "", seller: body.seller, txId: body.upstream.txId ?? null, amount: body.upstream.amount, asset: body.upstream.asset, latencyMs: body.upstream.latencyMs, body: body.body }];
  const summary = isPack
    ? `<tr><td class="muted">Order id</td><td class="mono">${esc(body.orderId)}</td></tr>
       <tr><td class="muted">You paid</td><td>${esc(fmt(body.quote.amount, "HBAR"))}</td></tr>
       <tr><td class="muted">Parts cost Interchange</td><td>${esc(fmt(body.cost.paid, "HBAR"))} (HBAR value; USDC parts converted at the network rate)</td></tr>
       <tr><td class="muted">Interchange margin</td><td>${esc(fmt(body.margin.amount, "HBAR"))} (${body.margin.bps / 100}%)</td></tr>`
    : "";
  $("#result").innerHTML = `<h2>Your purchase</h2>
    <div class="panel pad"><table><tbody>
      <tr><td class="muted" style="width:220px">Your settlement</td><td>${txCell(settlementTx)}</td></tr>
      <tr><td class="muted">Payer</td><td><a class="mono" href="${hashscanAccount(payer)}" target="_blank" rel="noopener">${esc(payer)}</a> <span id="label" class="small muted">looking up the payer label…</span></td></tr>
      <tr><td class="muted">Payment identifier</td><td class="mono small">${esc(paymentId)}</td></tr>
      ${summary}
    </tbody></table></div>
    <h2 style="margin-top:22px">Fan-out: what Interchange bought for you</h2>
    <div class="panel"><table>
      <thead><tr><th>Part</th><th>Seller (ENS)</th><th>Seller account</th><th class="num">Interchange paid</th><th class="num">Latency</th><th>Upstream transfer</th></tr></thead>
      <tbody>${parts
        .map(
          (p) => `<tr><td><span class="chip">${esc(p.category)}</span>${p.substitute ? ` <span class="chip probation">substitute</span>` : ""}</td>
          <td class="mono">${esc(p.seller)}${p.name ? `<div class="small muted">${esc(p.name)}</div>` : ""}</td>
          <td>${sellerAccount(p.seller)}</td>
          <td class="num">${esc(fmt(p.amount, p.asset))}</td>
          <td class="num">${p.latencyMs != null ? `${(p.latencyMs / 1000).toFixed(1)} s` : ""}</td>
          <td class="small">${txCell(p.txId)}</td></tr>`,
        )
        .join("")}</tbody></table></div>
    ${isPack && body.decisions?.length ? `<h2 style="margin-top:22px">Why these sellers</h2><div class="panel pad">${body.decisions
      .map((d) => `<div class="decision"><div class="meta"><span class="chip">${esc(d.type)}</span>${d.chosen ? `<span class="mono">${esc(d.chosen)}</span>` : ""}</div><div class="reason">${esc(d.reason)}</div></div>`)
      .join("")}</div>` : ""}
    <h2 style="margin-top:22px">What the sellers returned</h2>
    ${parts.map((p) => `<details><summary>${esc(p.category)} · ${esc(p.seller)}</summary><pre>${esc(JSON.stringify(p.body, null, 2))}</pre></details>`).join("")}
    <details><summary>Full response</summary><pre>${esc(JSON.stringify(body, null, 2))}</pre></details>`;
  linkTxs($("#result"), 12);
  if (settlementTx) void findLabel(settlementTx);
}

/** The API labels each settled payer (outside, arranged or own-test); read it back from the tape. */
async function findLabel(txId: string) {
  const node = $("#label");
  for (let i = 0; i < 5; i++) {
    const tape = await api<{ entries: TapeEntry[] }>("/tape").catch(() => ({ entries: [] as TapeEntry[] }));
    const hit = tape.entries.find((t) => t.side === "sell" && t.txId === txId);
    if (hit?.label) {
      node.innerHTML = `labelled <span class="chip ${esc(hit.label)}">${esc(hit.label)}</span> on the tape and ledger`;
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  node.textContent = "";
}

await loadSellers();
