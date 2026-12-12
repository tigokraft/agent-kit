#!/usr/bin/env bun
// Renders docs/assets/token-savings.svg from a live benchmark run: bun kb/scripts/bench-svg.ts
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runTask, summarize } from "../src/bench.ts";
import { TASKS } from "../src/bench-tasks.ts";

const s = summarize(await Promise.all(TASKS.map(runTask)));
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const num = (n: number) => n.toLocaleString("en-US");
const W = 880, LABEL = 250, BARX = LABEL + 20, BARW = 470, ROW = 38, TOP = 262;
const H = TOP + s.tasks.length * ROW + 92;
const MAXLOG = Math.log10(100000);
const w = (t: number) => Math.max(3, (Math.log10(Math.max(t, 1)) / MAXLOG) * BARW);
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const tile = (x: number, big: string, small: string, color: string) => `
  <rect x="${x}" y="84" width="256" height="104" rx="14" fill="#141414" stroke="#2a2a2a"/>
  <text x="${x + 20}" y="136" font-size="40" font-weight="700" fill="${color}">${big}</text>
  <text x="${x + 20}" y="164" font-size="13" fill="#9a9a9a">${small}</text>`;

const rows = s.tasks.map((t, i) => {
  const y = TOP + i * ROW;
  const label = t.id.replace(/^kit-/, "agent-kit · ").replace(/^web-/, "web-builder · ");
  return `
  <text x="32" y="${y + 18}" font-size="12.5" fill="#d4d4d4">${esc(label)}</text>
  <rect x="${BARX}" y="${y + 4}" width="${w(t.disciplined).toFixed(1)}" height="9" rx="4.5" fill="#555555"/>
  <rect x="${BARX}" y="${y + 16}" width="${w(t.v2).toFixed(1)}" height="9" rx="4.5" fill="#f5f5f5"/>
  <text x="${BARX + BARW + 14}" y="${y + 13}" font-size="11" fill="#9a9a9a">${num(t.disciplined)}</text>
  <text x="${BARX + BARW + 14}" y="${y + 25}" font-size="11" font-weight="600" fill="#f5f5f5">${num(t.v2)}  (${t.reductionDisciplined >= 0 ? "-" : "+"}${Math.abs(t.reductionDisciplined * 100).toFixed(0)}%)</text>`;
}).join("");

const ticks = [100, 1000, 10000, 100000].map((v) => {
  const x = BARX + w(v);
  return `<line x1="${x}" y1="${TOP - 8}" x2="${x}" y2="${TOP + s.tasks.length * ROW}" stroke="#2a2a2a" stroke-dasharray="3 4"/><text x="${x}" y="${TOP - 14}" font-size="10.5" fill="#777777" text-anchor="middle">${num(v)}</text>`;
}).join("");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif">
  <rect width="${W}" height="${H}" rx="22" fill="#0a0a0a"/>
  <text x="32" y="48" font-size="24" font-weight="700" fill="#ffffff">agent-kit <tspan fill="#bdbdbd">saves ${pct(s.aggregateReductionDisciplined)} of lookup tokens</tspan></text>
  <text x="32" y="69" font-size="13" fill="#9a9a9a">Code index and KB vs an agent that greps and reads line ranges. 10 real lookups on 2 repos.</text>
  ${tile(32, pct(s.aggregateReductionDisciplined), "token-weighted vs ranged agent", "#f5f5f5")}
  ${tile(312, pct(s.aggregateReduction), "token-weighted vs whole-file reads", "#bdbdbd")}
  ${tile(592, `${s.tasks.length - s.failures}/${s.tasks.length}`, "answers correct, no fallback needed", "#ffffff")}
  <text x="32" y="222" font-size="14" font-weight="600" fill="#ffffff">Tokens per task <tspan font-weight="400" fill="#777777">(log scale)</tspan></text>
  <rect x="${BARX}" y="208" width="10" height="10" rx="3" fill="#555555"/><text x="${BARX + 16}" y="217" font-size="11.5" fill="#9a9a9a">without KB (ranged)</text>
  <rect x="${BARX + 150}" y="208" width="10" height="10" rx="3" fill="#f5f5f5"/><text x="${BARX + 166}" y="217" font-size="11.5" fill="#9a9a9a">with KB v2</text>
  ${ticks}${rows}
  <text x="32" y="${H - 44}" font-size="11.5" fill="#9a9a9a">Per-task mean vs ranged agent is ${pct(s.meanReductionDisciplined)}: cheap greps (few importers, file structure) leave little to save.</text>
  <text x="32" y="${H - 26}" font-size="11.5" fill="#777777">Proxy: tool output and file reads at 4 chars/token. Model output and reasoning are not counted, so this is not a cut in total usage.</text>
  <text x="32" y="${H - 10}" font-size="11" fill="#5e5e5e">Regenerate with bun kb/scripts/bench-svg.ts · details in docs/benchmark.md</text>
</svg>
`;
const out = join(import.meta.dir, "../../docs/assets/token-savings.svg");
mkdirSync(join(out, ".."), { recursive: true });
writeFileSync(out, svg);
console.log(`wrote ${out}`);
