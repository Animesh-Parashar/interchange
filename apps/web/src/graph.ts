// Live routing graph on the board: Interchange in the middle, one node per seller team read
// from the catalogue, the teams it has paid highlighted. Packets replay the shape of an order:
// buyer -> Interchange, Interchange -> sellers, deliveries back, then the answer to the buyer.
import { esc } from "./common.ts";
import type { CatalogueSeller } from "./types.ts";

const NS = "http://www.w3.org/2000/svg";
const HUB = { x: 300, y: 236 };
const BUYER = { x: 52, y: 236 };

interface Node { team: string; label: string; x: number; y: number; paid: boolean }
let nodes: Node[] = [];
let svg: SVGSVGElement | null = null;
let started = false;
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

const label = (ens: string) => {
  const l = ens.replace(/\.interchange\.eth$/, "");
  return l.length > 16 ? l.slice(0, 15) + "…" : l;
};

export function renderGraph(sellers: CatalogueSeller[], paidAccounts: Set<string>) {
  svg = document.querySelector<SVGSVGElement>("#net");
  if (!svg) return;
  const teams = new Map<string, { label: string; paid: boolean }>();
  for (const s of [...sellers].sort((a, b) => a.ens.localeCompare(b.ens))) {
    const key = s.team ?? s.payTo;
    const t = teams.get(key) ?? { label: label(s.ens), paid: false };
    if (paidAccounts.has(s.payTo)) t.paid = true;
    teams.set(key, t);
  }
  // Paid teams first so they sit on the open, right-hand side of the ring.
  const list = [...teams.entries()].sort((a, b) => Number(b[1].paid) - Number(a[1].paid));
  const n = list.length;
  const span = (290 * Math.PI) / 180; // leave the left side free for the buyer
  nodes = list.map(([team, t], i) => {
    // 0, -1, +1, -2, +2 … steps from the right-hand axis, so the first (paid) teams face the reader.
    const a = (i % 2 ? -1 : 1) * Math.ceil(i / 2) * (span / Math.max(n, 1));
    const r = t.paid ? 150 : i % 2 ? 190 : 174;
    return { team, label: t.label, x: HUB.x + r * Math.cos(a), y: HUB.y + r * 0.86 * Math.sin(a), paid: t.paid };
  });

  const edges = nodes.map((p) => `<line class="edge ${p.paid ? "paid" : ""}" x1="${HUB.x}" y1="${HUB.y}" x2="${p.x.toFixed(1)}" y2="${p.y.toFixed(1)}"/>`).join("");
  const dots = nodes
    .map((p, i) => {
      const right = p.x >= HUB.x;
      const lx = right ? 12 : -12;
      return `<g class="node ${p.paid ? "paid" : ""}" style="animation-delay:${(i % 7) * -0.8}s"><title>${esc(p.team)}</title>
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.paid ? 8 : 5}"/>
        <circle class="core" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.paid ? 3 : 1.6}"/>
        ${p.paid ? `<text x="${(p.x + lx).toFixed(1)}" y="${(p.y + 4).toFixed(1)}" text-anchor="${right ? "start" : "end"}">${esc(p.label)}</text>` : ""}
      </g>`;
    })
    .join("");
  svg.innerHTML = `
    <line class="edge" x1="${BUYER.x}" y1="${BUYER.y}" x2="${HUB.x}" y2="${HUB.y}" stroke-dasharray="3 5"/>
    ${edges}
    <g id="pkts"></g>
    ${dots}
    <g class="buyer"><circle cx="${BUYER.x}" cy="${BUYER.y}" r="16"/><text x="${BUYER.x}" y="${BUYER.y + 34}" text-anchor="middle">buyer</text>
      <text x="${BUYER.x}" y="${BUYER.y + 4}" text-anchor="middle" style="font-weight:700">x402</text></g>
    <g class="hub"><circle class="ring" cx="${HUB.x}" cy="${HUB.y}" r="26"/><circle class="body" cx="${HUB.x}" cy="${HUB.y}" r="26"/>
      <text x="${HUB.x}" y="${HUB.y + 4}" text-anchor="middle">IX</text>
      <text class="label" x="${HUB.x}" y="${HUB.y + 48}" text-anchor="middle">interchange.eth</text></g>`;
  if (!started && !reduced) {
    started = true;
    loop();
  }
}

interface Pkt { el: SVGCircleElement; from: { x: number; y: number }; to: { x: number; y: number }; t0: number; ms: number }
const live: Pkt[] = [];

function send(from: { x: number; y: number }, to: { x: number; y: number }, cls: string, ms: number, delay = 0) {
  const g = svg?.querySelector("#pkts");
  if (!g) return;
  const el = document.createElementNS(NS, "circle");
  el.setAttribute("r", "4");
  el.setAttribute("class", `pkt ${cls}`);
  el.setAttribute("cx", String(from.x));
  el.setAttribute("cy", String(from.y));
  el.style.opacity = "0";
  g.appendChild(el);
  live.push({ el, from, to, t0: performance.now() + delay, ms });
}

/** One order: pay in, fan out to a few paid teams (or any team if none are paid yet), deliver back. */
function order() {
  const paid = nodes.filter((p) => p.paid);
  const pool = paid.length ? paid : nodes;
  if (!pool.length) return;
  const k = 1 + Math.floor(Math.random() * Math.min(3, pool.length));
  const picks = [...pool].sort(() => Math.random() - 0.5).slice(0, k);
  send(BUYER, HUB, "pay", 700);
  picks.forEach((p, i) => {
    send(HUB, p, "", 650, 750 + i * 90);
    send(p, HUB, "back", 650, 1550 + i * 90);
  });
  send(HUB, BUYER, "back", 700, 2400 + k * 90);
}

function loop() {
  let next = 0;
  const tick = (now: number) => {
    if (now > next) {
      order();
      next = now + 2600 + Math.random() * 900;
    }
    for (let i = live.length - 1; i >= 0; i--) {
      const p = live[i]!;
      const k = (now - p.t0) / p.ms;
      if (k < 0) continue;
      if (k >= 1) {
        p.el.remove();
        live.splice(i, 1);
        continue;
      }
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      p.el.setAttribute("cx", (p.from.x + (p.to.x - p.from.x) * e).toFixed(1));
      p.el.setAttribute("cy", (p.from.y + (p.to.y - p.from.y) * e).toFixed(1));
      p.el.style.opacity = String(Math.min(1, k * 6, (1 - k) * 6));
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
