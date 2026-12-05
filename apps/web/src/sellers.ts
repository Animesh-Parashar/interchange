import { $, api, chrome, esc, hashscanAccount } from "./common.ts";
import type { CatalogueResponse } from "./types.ts";

chrome("sellers");

interface TypedDataResponse {
  ens: string;
  hederaAccount?: string;
  account: string;
  expiresAt: string;
  typedData: { domain: { chainId: number | string } };
}
interface Eip1193 { request(a: { method: string; params?: unknown[] }): Promise<unknown> }

const SEPOLIA = "0xaa36a7";
let td: TypedDataResponse | undefined;
let signature: string | undefined;

async function loadNames() {
  const c = await api<CatalogueResponse>("/catalogue");
  const names = c.sellers.filter((s) => s.source.kind === "ens").map((s) => s.ens).sort();
  $("#name").innerHTML = `<option value="">Choose…</option>` + names.map((n) => `<option>${esc(n)}</option>`).join("");
}

$("#name").addEventListener("change", async () => {
  td = undefined;
  signature = undefined;
  $<HTMLButtonElement>("#sign").disabled = true;
  $<HTMLButtonElement>("#submit").disabled = true;
  $("#sign-out").innerHTML = "";
  $("#submit-out").innerHTML = "";
  const ens = $<HTMLSelectElement>("#name").value;
  if (!ens) return;
  const out = $("#td");
  out.innerHTML = `<span class="muted">Reading ${esc(ens)} on ENS and its account on the mirror node…</span>`;
  try {
    const res = await fetch(`/claim/${encodeURIComponent(ens)}/typed-data`);
    const body = (await res.json()) as TypedDataResponse & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    td = body;
    out.innerHTML = `Pays Hedera account ${body.hederaAccount ? `<a class="mono" href="${hashscanAccount(body.hederaAccount)}" target="_blank" rel="noopener">${esc(body.hederaAccount)}</a>` : "—"},
      whose EVM alias is <span class="mono">${esc(body.account)}</span>. Sign with the wallet that holds this address.
      Consent valid until ${esc(new Date(Number(body.expiresAt) * 1000).toLocaleDateString())}.
      <details><summary>Typed data</summary><pre>${esc(JSON.stringify(body.typedData, null, 2))}</pre></details>`;
    $<HTMLButtonElement>("#sign").disabled = false;
  } catch (e) {
    out.innerHTML = `<span class="err">${esc((e as Error).message)}</span>`;
  }
});

$("#sign").addEventListener("click", async () => {
  const out = $("#sign-out");
  const eth = (window as { ethereum?: Eip1193 }).ethereum;
  if (!eth) {
    out.innerHTML = `<span class="err">No browser wallet found. Install one (for example MetaMask) or use the claim command.</span>`;
    return;
  }
  if (!td) return;
  try {
    const [addr] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
    if (addr?.toLowerCase() !== td.account.toLowerCase()) {
      out.innerHTML = `<span class="err">Your wallet is ${esc(addr)}, but this subname's account has alias ${esc(td.account)}.</span>`;
      return;
    }
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA }] }).catch(() => undefined);
    signature = (await eth.request({ method: "eth_signTypedData_v4", params: [addr, JSON.stringify(td.typedData)] })) as string;
    out.innerHTML = `Signed: <span class="mono small">${esc(signature.slice(0, 18))}…</span>`;
    $<HTMLButtonElement>("#submit").disabled = false;
  } catch (e) {
    out.innerHTML = `<span class="err">${esc((e as Error).message)}</span>`;
  }
});

$("#submit").addEventListener("click", async () => {
  if (!td || !signature) return;
  const out = $("#submit-out");
  $<HTMLButtonElement>("#submit").disabled = true;
  out.innerHTML = `<span class="muted">Interchange is checking the signature and writing your records on Sepolia… this can take up to a minute.</span>`;
  try {
    const res = await fetch("/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ens: td.ens, hederaAccount: td.hederaAccount, evmAddress: td.account, signature, expiresAt: Number(td.expiresAt) }),
    });
    const body = (await res.json()) as { status?: string; error?: string; txs?: Record<string, { etherscan: string }> };
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    const txs = Object.entries(body.txs ?? {})
      .map(([k, t]) => `<a href="${esc(t.etherscan)}" target="_blank" rel="noopener">${esc(k)}</a>`)
      .join(" · ");
    out.innerHTML = `<b>${esc(body.status)}</b>${txs ? `: ${txs}` : ""}<details><summary>Response</summary><pre>${esc(JSON.stringify(body, null, 2))}</pre></details>`;
  } catch (e) {
    out.innerHTML = `<span class="err">${esc((e as Error).message)}</span>`;
    $<HTMLButtonElement>("#submit").disabled = false;
  }
});

await loadNames().catch(() => ($("#td").innerHTML = `<span class="err">Could not load the catalogue.</span>`));
