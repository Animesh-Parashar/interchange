import { decodePaymentRequiredHeader } from "@x402/core/http";
import { $, chrome, esc, fmt, hashscanAccount } from "./common.ts";
import script from "./examples/buy-pack.ts?raw";

chrome("integrate");

const origin = location.origin;
const body = '{"pair":"HBAR-USDC"}';
$("#curl").textContent = `curl -i -X POST ${origin}/pack/pretrade \\\n  -H 'content-type: application/json' \\\n  -d '${body}'`;
$("#script").textContent = script.replace("https://interchange-api-4vid.onrender.com", origin);

$("#run").addEventListener("click", async () => {
  const out = $("#run-out");
  out.innerHTML = `<span class="muted">Requesting…</span>`;
  try {
    const res = await fetch("/pack/pretrade", { method: "POST", headers: { "content-type": "application/json" }, body });
    const header = res.headers.get("PAYMENT-REQUIRED");
    if (!header) {
      out.innerHTML = `HTTP ${res.status}: <pre>${esc((await res.text()).slice(0, 800))}</pre>`;
      return;
    }
    const required = decodePaymentRequiredHeader(header);
    const a = required.accepts[0]!;
    out.innerHTML = `<div><b>HTTP ${res.status} Payment Required</b>: ${esc(fmt(a.amount, a.asset === "0.0.0" ? "HBAR" : a.asset))} to
      <a class="mono" href="${hashscanAccount(a.payTo)}" target="_blank" rel="noopener">${esc(a.payTo)}</a>.
      Decoded <code>PAYMENT-REQUIRED</code>:</div><pre>${esc(JSON.stringify(required, null, 2))}</pre>`;
  } catch (e) {
    out.innerHTML = `<span class="err">${esc((e as Error).message)}</span>`;
  }
});
