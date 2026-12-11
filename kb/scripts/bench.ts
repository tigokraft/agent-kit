#!/usr/bin/env bun
// Phase 6 benchmark: token cost of 10 lookup tasks with and without KB v2.
// Usage: bun kb/scripts/bench.ts [--json] [--target 0.9]     (BENCH_WEB_REPO overrides the web repo path)
// Exit 1 when the aggregate (token-weighted) reduction against the ranged baseline is below --target (default 0.9).
import { formatReport, runTask, summarize } from "../src/bench.ts";
import { TASKS } from "../src/bench-tasks.ts";

const args = process.argv.slice(2);
const target = Number(args[args.indexOf("--target") + 1] || 0.9);
const results = [];
for (const t of TASKS) results.push(await runTask(t));
const s = summarize(results);
console.log(args.includes("--json") ? JSON.stringify(s, null, 2) : formatReport(s));
// the gate is token-weighted (what a token bill measures) against the honest, ranged baseline
process.exit(s.aggregateReductionDisciplined >= target ? 0 : 1);
