import "./style.css";

export const MIRROR = "https://testnet.mirrornode.hedera.com";
export const DECISION_TOPIC = "0.0.11748899";
export const LEDGER_TOPIC = "0.0.11748897";
export const REPO = "https://github.com/Animesh-Parashar/interchange";

export const esc = (v: unknown): string =>
  String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

export const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { accept: "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return (await res.json()) as T;
}

export async function mirror<T>(path: string): Promise<T> {
  const res = await fetch(MIRROR + path);
  if (!res.ok) throw new Error(`mirror ${path} answered ${res.status}`);
  return (await res.json()) as T;
}

// ---------- amounts ----------

interface TokenInfo { decimals: number; symbol: string }
const tokens = new Map<string, Promise<TokenInfo>>([["HBAR", Promise.resolve({ decimals: 8, symbol: "HBAR" })]]);
tokens.set("0.0.0", tokens.get("HBAR")!);

/** Decimals and symbol of an asset, read from the mirror node for HTS tokens. */
export function tokenInfo(asset: string): Promise<TokenInfo> {
  let t = tokens.get(asset);
  if (!t) {
    t = mirror<{ decimals: string; symbol: string }>(`/api/v1/tokens/${asset}`)
      .then((r) => ({ decimals: Number(r.decimals), symbol: r.symbol }))
      .catch(() => ({ decimals: 0, symbol: asset }));
    tokens.set(asset, t);
  }
  return t;
}
const known = new Map<string, TokenInfo>([["HBAR", { decimals: 8, symbol: "HBAR" }], ["0.0.0", { decimals: 8, symbol: "HBAR" }]]);

/** Loads token metadata for the given assets so `fmt` can format synchronously. */
export async function loadTokens(assets: Iterable<string>) {
  await Promise.all([...new Set(assets)].map(async (a) => known.set(a, await tokenInfo(a))));
}

export function units(raw: string | bigint, decimals: number): string {
  let v = BigInt(raw);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = decimals ? (v % base).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
}

/** Formats an amount in the asset's smallest unit, e.g. tinybar. */
export function fmt(raw: string | bigint, asset: string): string {
  const t = known.get(asset);
  if (!t) return `${raw} units of ${asset}`;
  return `${units(raw, t.decimals)} ${t.symbol}`;
}
export const symbolOf = (asset: string) => known.get(asset)?.symbol ?? asset;

// ---------- links ----------

export const hashscanTs = (ts: string) => `https://hashscan.io/testnet/transaction/${ts}`;
export const hashscanAccount = (id: string) => `https://hashscan.io/testnet/account/${id}`;
export const hashscanTopic = (id: string) => `https://hashscan.io/testnet/topic/${id}`;
export const ensApp = (name: string) => `https://sepolia.app.ens.domains/${name}`;
export const etherscanAddress = (a: string) => `https://sepolia.etherscan.io/address/${a}`;

/** 0.0.1@123.456 -> 0.0.1-123-000000456 (mirror node form). */
export function txIdToMirror(txId: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]!.padStart(9, "0")}` : txId.trim();
}

const consensus = new Map<string, Promise<string | null>>();
/**
 * Consensus timestamp of a transaction id, from the mirror node. Retries while the
 * transaction is still propagating (a few seconds after it reaches consensus).
 */
export function consensusOf(txId: string, tries = 1): Promise<string | null> {
  const id = txIdToMirror(txId);
  const hit = consensus.get(id);
  if (hit) return hit;
  const p = (async () => {
    for (let i = 0; i < tries; i++) {
      try {
        const r = await mirror<{ transactions: { consensus_timestamp: string; result: string }[] }>(`/api/v1/transactions/${id}`);
        const t = r.transactions?.[0];
        if (t) return t.consensus_timestamp;
      } catch {
        /* not yet on the mirror node */
      }
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 2500));
    }
    return null;
  })();
  consensus.set(id, p);
  p.then((v) => v === null && consensus.delete(id));
  return p;
}

/** Fills every `[data-tx]` placeholder under `root` with a HashScan link (consensus timestamp form). */
export function linkTxs(root: ParentNode, tries = 1) {
  root.querySelectorAll<HTMLElement>("[data-tx]").forEach(async (node) => {
    const tx = node.dataset.tx!;
    node.removeAttribute("data-tx");
    const ts = await consensusOf(tx, tries);
    node.innerHTML = ts
      ? `<a href="${hashscanTs(ts)}" target="_blank" rel="noopener" title="${esc(tx)}">${esc(ts)}</a>`
      : `<span class="muted" title="not found on the mirror node yet">${esc(tx)}</span>`;
  });
}

export function ago(iso: string | number): string {
  const t = typeof iso === "number" ? iso : Date.parse(iso);
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// ---------- chrome ----------

const LOGO = `<svg viewBox="0 0 26 26" aria-hidden="true"><rect x="1" y="1" width="24" height="24" rx="7" fill="#c6ff3d"/><g class="spin"><circle cx="13" cy="6.5" r="2.2" fill="#07080a"/><circle cx="18.6" cy="16.2" r="2.2" fill="#07080a"/><circle cx="7.4" cy="16.2" r="2.2" fill="#07080a"/></g><circle cx="13" cy="13" r="2.6" fill="none" stroke="#07080a" stroke-width="1.6"/></svg>`;

/** Fades sections in as they scroll into view. */
export function reveal(root: ParentNode = document) {
  const els = root.querySelectorAll<HTMLElement>("main > section, main > .grid2, main > .steps, .tiles, .flow");
  if (!("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver(
    (entries) => entries.forEach((e) => e.isIntersecting && (e.target.classList.add("in"), io.unobserve(e.target))),
    { threshold: 0.08 },
  );
  els.forEach((el) => {
    el.classList.add("reveal");
    io.observe(el);
  });
}

/** Animates a number from 0 to its value; `format` renders each frame. */
export function countUp(el: HTMLElement, to: number, format: (n: number) => string, ms = 1100) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return void (el.innerHTML = format(to));
  const t0 = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - t0) / ms);
    el.innerHTML = format(to * (1 - Math.pow(1 - k, 3)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

export function chrome(active: "board" | "pay" | "integrate" | "sellers") {
  const link = (href: string, key: string, text: string) => `<a href="${href}" class="${key === active ? "on" : ""}">${text}</a>`;
  document.body.insertAdjacentHTML(
    "afterbegin",
    `<header class="top"><div class="wrap">
      <a class="brand" href="/">${LOGO}Interchange</a>
      <nav>${link("/", "board", "Board")}${link("/pay/", "pay", "Pay")}${link("/integrate/", "integrate", "Integrate")}${link("/sellers/", "sellers", "Sellers")}</nav>
      <span class="net"><span class="dot"></span>Hedera testnet · ENS Sepolia</span>
    </div></header>`,
  );
  document.body.insertAdjacentHTML(
    "beforeend",
    `<footer><div class="wrap">
      Ledger topic <a href="${hashscanTopic(LEDGER_TOPIC)}" target="_blank" rel="noopener">${LEDGER_TOPIC}</a> ·
      decision topic <a href="${hashscanTopic(DECISION_TOPIC)}" target="_blank" rel="noopener">${DECISION_TOPIC}</a> ·
      <a href="/.well-known/x402">/.well-known/x402</a> · <a href="/api">API index</a> ·
      <a href="${REPO}" target="_blank" rel="noopener">source</a>
    </div></footer>`,
  );
  reveal();
}
