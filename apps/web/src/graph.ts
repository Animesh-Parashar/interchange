// Live routing graph on the board: Interchange in the middle, one node per seller team read
// from the catalogue, the teams it has paid highlighted. Packets replay the shape of an order:
// buyer -> Interchange, Interchange -> sellers, deliveries back, then the answer to the buyer.
import { esc } from "./common.ts";
import type { CatalogueSeller } from "./types.ts";

const NS = "http://www.w3.org/2000/svg";
const HUB = { x: 320, y: 236 };
const BUYER = { x: 52, y: 236 };

interface Node { team: string; label: string; x: number; y: number; cx: number; cy: number; r: number; paid: boolean }

/** Small seeded PRNG, so the layout is random-looking but the same on every load. */
function rng(seed: string) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

/** Scatters teams over the frame, then pushes them apart so no two overlap and none crowds the hub. */
function scatter(teams: { team: string; label: string; paid: boolean }[]): Node[] {
  const box = { x0: 140, x1: 570, y0: 56, y1: 420 };
  // Paid teams: spread around the hub at uneven angles, avoiding straight down (the hub's
  // name) and straight left (the buyer's line), so their labels never collide.
  const paid = teams.filter((t) => t.paid);
  const free = [-80, -35, 10, 55, 100, 145, 215, 250].map((d) => (d * Math.PI) / 180);
  const step = Math.max(1, Math.floor(free.length / Math.max(paid.length, 1)));
  const ns = teams.map((t) => {
    const r = rng(t.team);
    const base = { ...t, cx: 0, cy: 0, r: t.paid ? 8 : 3.5 + r() * 2.5, bend: r() - 0.5, fixed: t.paid };
    if (t.paid) {
      const i = paid.indexOf(t);
      const a = free[(i * step) % free.length]! + (r() - 0.5) * 0.3, d = 125 + r() * 45;
      return { ...base, x: HUB.x + Math.cos(a) * d * 1.25, y: HUB.y + Math.sin(a) * d };
    }
    return { ...base, x: box.x0 + r() * (box.x1 - box.x0), y: box.y0 + r() * (box.y1 - box.y0) };
  });
  for (let it = 0; it < 120; it++) {
    for (const p of ns) {
      if (p.fixed) continue;
      for (const q of ns) {
        if (p === q) continue;
        const dx = p.x - q.x, dy = p.y - q.y, dist = Math.hypot(dx, dy) || 0.01;
        const min = p.paid && q.paid ? 78 : p.paid || q.paid ? 60 : 50;
        if (dist < min) { p.x += (dx / dist) * (min - dist) * 0.5; p.y += (dy / dist) * (min - dist) * 0.5; }
      }
      const hx = p.x - HUB.x, hy = p.y - HUB.y, hd = Math.hypot(hx, hy) || 0.01;
      if (hd < 95) { p.x += (hx / hd) * (95 - hd); p.y += (hy / hd) * (95 - hd); }
      // Keep clear of the hub's name and of the buyer's line.
      if (Math.abs(p.x - HUB.x) < 90 && p.y > HUB.y + 20 && p.y < HUB.y + 70) p.y = HUB.y + 70 + (p.y - HUB.y - 20) * 0.2;
      if (p.x < HUB.x - 40 && Math.abs(p.y - HUB.y) < 22) p.y += p.y >= HUB.y ? 22 - (p.y - HUB.y) : -22 - (p.y - HUB.y);
      p.x = Math.min(box.x1, Math.max(box.x0, p.x));
      p.y = Math.min(box.y1, Math.max(box.y0, p.y));
    }
  }
  return ns.map(({ bend, fixed: _f, ...p }) => {
    const mx = (HUB.x + p.x) / 2, my = (HUB.y + p.y) / 2, k = bend * 0.5;
    return { ...p, cx: mx - (p.y - HUB.y) * k, cy: my + (p.x - HUB.x) * k };
  });
}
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
  nodes = scatter([...teams.entries()].map(([team, t]) => ({ team, ...t })));

  const curve = (p: Node) => `M${HUB.x},${HUB.y} Q${p.cx.toFixed(1)},${p.cy.toFixed(1)} ${p.x.toFixed(1)},${p.y.toFixed(1)}`;
  const edges = nodes.map((p) => `<path class="edge ${p.paid ? "paid" : "faint"}" d="${curve(p)}"/>`).join("");
  // A loose mesh between neighbouring sellers, so the picture reads as a network, not a star.
  const mesh = new Set<string>();
  nodes.forEach((p, i) => {
    nodes
      .map((q, j) => ({ j, d: Math.hypot(p.x - q.x, p.y - q.y) }))
      .filter((o) => o.j !== i)
      .sort((x, y) => x.d - y.d)
      .slice(0, 2)
      .forEach((o) => mesh.add([Math.min(i, o.j), Math.max(i, o.j)].join()));
  });
  const meshLines = [...mesh]
    .map((k) => k.split(",").map(Number))
    .map(([i, j]) => `<line class="mesh" x1="${nodes[i!]!.x.toFixed(1)}" y1="${nodes[i!]!.y.toFixed(1)}" x2="${nodes[j!]!.x.toFixed(1)}" y2="${nodes[j!]!.y.toFixed(1)}"/>`)
    .join("");
  const dots = nodes
    .map((p, i) => {
      const left = p.x < HUB.x || p.x > 440; // labels point away from the hub and stay in the frame
      return `<g class="node ${p.paid ? "paid" : ""}" style="animation-delay:${(i % 7) * -0.8}s"><title>${esc(p.team)}</title>
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.r}"/>
        <circle class="core" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.paid ? 3 : 1.6}"/>
        ${p.paid ? `<text x="${(p.x + (left ? -13 : 13)).toFixed(1)}" y="${(p.y + 4).toFixed(1)}" text-anchor="${left ? "end" : "start"}">${esc(p.label)}</text>` : ""}
      </g>`;
    })
    .join("");
  svg.innerHTML = `
    ${meshLines}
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

type Pt = { x: number; y: number };
interface Pkt { el: SVGCircleElement; from: Pt; to: Pt; via: Pt; t0: number; ms: number }
const live: Pkt[] = [];

function send(from: Pt, to: Pt, cls: string, ms: number, delay = 0, via: Pt = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }) {
  const g = svg?.querySelector("#pkts");
  if (!g) return;
  const el = document.createElementNS(NS, "circle");
  el.setAttribute("r", "4");
  el.setAttribute("class", `pkt ${cls}`);
  el.setAttribute("cx", String(from.x));
  el.setAttribute("cy", String(from.y));
  el.style.opacity = "0";
  g.appendChild(el);
  live.push({ el, from, to, via, t0: performance.now() + delay, ms });
}

/** One order: pay in, fan out to a few paid teams (or any team if none are paid yet), deliver back. */
function order() {
  const paid = nodes.filter((p) => p.paid);
  const pool = paid.length ? paid : nodes;
  if (!pool.length) return;
  const k = 1 + Math.floor(Math.random() * Math.min(3, pool.length));
  const picks = [...pool].sort(() => Math.random() - 0.5).slice(0, k);
  const cap = document.querySelector<HTMLElement>("#graph-step");
  const say = (text: string, cls: string, at: number) =>
    setTimeout(() => cap && ((cap.textContent = text), (cap.className = `step-cap ${cls}`)), at);
  say("① buyer pays over x402 (verified, not settled)", "pay", 0);
  say(`② buying from ${picks.map((p) => p.label).join(", ")}`, "buy", 750);
  say("③ every part delivered", "ok", 1550);
  say("④ buyer's payment settled", "ok", 2400 + k * 90);
  send(BUYER, HUB, "pay", 700);
  picks.forEach((p, i) => {
    const via = { x: p.cx, y: p.cy };
    send(HUB, p, "", 650, 750 + i * 90, via);
    send(p, HUB, "back", 650, 1550 + i * 90, via);
  });
  send(HUB, BUYER, "back", 700, 2400 + k * 90);
}

function loop() {
  let next = 0;
  const tick = (now: number) => {
    if (now > next) {
      order();
      next = now + 4200 + Math.random() * 800;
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
      const u = 1 - e; // quadratic Bezier through the edge's control point
      p.el.setAttribute("cx", (u * u * p.from.x + 2 * u * e * p.via.x + e * e * p.to.x).toFixed(1));
      p.el.setAttribute("cy", (u * u * p.from.y + 2 * u * e * p.via.y + e * e * p.to.y).toFixed(1));
      p.el.style.opacity = String(Math.min(1, k * 6, (1 - k) * 6));
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
