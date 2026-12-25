#!/usr/bin/env bun
// What each finished job cost in tokens over all its workers, next to how good the work was.
//   job-score add JOB --agent ID[:PART][@SHARE]... --kind tests|code|review|docs
//             --tests-kept N --tests-changed N --rounds N --lines N [--gate RECORD] [--note TEXT]
//   job-score report [--since 7d]
// ID is a worker's id or its start. PART is one task of a resumed worker. SHARE (0..1) splits a worker over jobs.
// A missing price is an error. add appends one line to the ledger; report reads it with the token counts of claude-usage (same folder).
// report: jobs added in the range (all their tokens), then the tokens of the range that belong to no job.
// Cost = tokens of each kind x that model's price (long prompts: its long price) in job-score-prices.json.
// Env: JOB_SCORE_LEDGER (default $KB_HOME/workers/jobs.jsonl, KB_HOME ~/.kb), JOB_SCORE_PRICES, JOB_SCORE_LOGS.
// Exit codes: 0 ok · 1 refused, or a price or a log is missing · 2 usage error.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const KINDS = ["tests", "code", "review", "docs"];
const TOKENS = ["input", "cache_read", "cache_write_5m", "cache_write_1h", "output"] as const;
type Kinds = Record<(typeof TOKENS)[number], number>;
/** `long` is the part of the sums that came from requests whose prompt was over the price file's `long_over`. */
type Tokens = Kinds & { long: Kinds };
type Use = { models: Record<string, Tokens>; first: string; last: string };
type Agent = Use & { id: string; description: string; type: string | null; session: string; parts: (Use & { part: number })[] };
type Claim = { id: string; part: number; share: number };
type Job = {
  at: string; job: string; kind: string; agents: Claim[];
  testsKept: number; testsChanged: number; rounds: number; lines: number; gate?: string; note?: string;
};

const ledger =
  process.env.JOB_SCORE_LEDGER ?? join(process.env.KB_HOME ?? join(homedir(), ".kb"), "workers", "jobs.jsonl");
const priceFile = process.env.JOB_SCORE_PRICES ?? join(import.meta.dir, "job-score-prices.json");

function die(message: string, code = 1): never {
  console.error(`job-score: ${message}`);
  process.exit(code);
}

const prices = () => JSON.parse(readFileSync(priceFile, "utf8"));

function usage(args: string[]): Agent[] {
  const root = process.env.JOB_SCORE_LOGS;
  const split = prices().long_over;
  const all = [join(import.meta.dir, "claude-usage"), "--json", ...(root ? ["--root", root] : [])];
  all.push(...(split ? ["--split", String(split)] : []), ...args);
  const r = spawnSync("python3", all, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) die(`claude-usage failed: ${r.stderr || r.error}`);
  return JSON.parse(r.stdout);
}

function readJobs(): Job[] {
  if (!existsSync(ledger)) return [];
  return readFileSync(ledger, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/** Sum of the shares that jobs hold of one part of a worker. */
const claimed = (jobs: Job[], id: string, part: number) =>
  jobs.flatMap((j) => j.agents)
    .filter((c) => c.id === id && c.part === part)
    .reduce((sum, c) => sum + c.share, 0);

function add(name: string, values: Record<string, string | string[] | undefined>): void {
  const count = (flag: string) => {
    const v = values[flag];
    if (typeof v !== "string" || !/^\d+$/.test(v)) die(`--${flag} wants a whole number`, 2);
    return Number(v);
  };
  const kind = values.kind as string;
  if (!KINDS.includes(kind)) die(`--kind wants ${KINDS.join("|")}`, 2);
  const specs = ((values.agent as string[] | undefined) ?? []).map((spec) => {
    const m = /^([\w-]+)(?::(\d+))?(?:@(\d*\.?\d+))?$/.exec(spec);
    const share = Number(m?.[3] ?? 1);
    if (!m || !(share > 0 && share <= 1)) die(`bad --agent ${spec}: want ID[:PART][@SHARE], 0 < SHARE <= 1`, 2);
    return { prefix: m[1]!, part: m[2] === undefined ? undefined : Number(m[2]), share };
  });
  if (!specs.length) die("add wants at least one --agent", 2);
  const job: Job = {
    at: new Date().toISOString(), job: name, kind, agents: [],
    testsKept: count("tests-kept"), testsChanged: count("tests-changed"), rounds: count("rounds"), lines: count("lines"),
    gate: values.gate as string | undefined, note: values.note as string | undefined,
  };
  const jobs = readJobs();
  if (jobs.some((j) => j.job === name)) die(`job ${name} is already in ${ledger}`);
  const found = usage(specs.flatMap((s) => ["--agent", s.prefix]));
  for (const { prefix, part, share } of specs) {
    const match = found.filter((a) => a.id.startsWith(prefix));
    if (match.length !== 1) die(match.length ? `agent ${prefix} matches ${match.length} workers` : `no log for agent ${prefix}`);
    const { id, parts } = match[0]!;
    if (part !== undefined && !parts.some((p) => p.part === part)) die(`agent ${prefix} has no part ${part}`);
    // Without :PART the job gets the parts that exist now, so that a later resume is not counted in it.
    for (const p of part === undefined ? parts.map((p) => p.part) : [part]) job.agents.push({ id, part: p, share });
  }
  for (const a of found) {
    for (const { part } of a.parts) {
      if (claimed([...jobs, job], a.id, part) > 1 + 1e-9) die(`shares of agent ${a.id} part ${part} are over 1`);
    }
  }
  mkdirSync(dirname(ledger), { recursive: true });
  appendFileSync(ledger, JSON.stringify(job) + "\n");
  console.log(`added ${name} to ${ledger}`);
}

/** Adds share x the tokens of one use to the per-model sums. */
function collect(into: Record<string, Tokens>, use: Use, share: number): void {
  const zero = () => ({ input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0 });
  for (const [model, tokens] of Object.entries(use.models)) {
    const sum = (into[model] ??= { ...zero(), long: zero() });
    for (const k of TOKENS) {
      sum[k] += share * tokens[k];
      sum.long[k] += share * tokens.long[k];
    }
  }
}

const unpriced = new Set<string>();

/** Dollars, or undefined when a model has no complete price (source, date and every rate, also of its long tier). */
function cost(models: Record<string, Tokens>): number | undefined {
  const table = prices().models;
  let sum: number | undefined = 0;
  for (const [model, tokens] of Object.entries(models)) {
    const p = table[model];
    const complete = p?.source && p.date && [p, p.long ?? p].every((r) => TOKENS.every((k) => typeof r[k] === "number"));
    if (!complete) {
      unpriced.add(model);
      sum = undefined;
    } else if (sum !== undefined) {
      for (const k of TOKENS) sum += ((tokens[k] - tokens.long[k]) * p[k] + tokens.long[k] * (p.long ?? p)[k]) / 1e6;
    }
  }
  return sum;
}

const dollars = (v: number | undefined) => (v === undefined ? "no price" : `$${v.toFixed(4)}`);
const row = (model: string, t: Tokens) =>
  `    ${model}  input ${Math.round(t.input)}  cache-read ${Math.round(t.cache_read)}` +
  `  write-5m ${Math.round(t.cache_write_5m)}  write-1h ${Math.round(t.cache_write_1h)}  output ${Math.round(t.output)}`;

function report(since: string): void {
  const m = /^(\d+)([mhd])$/.exec(since) ?? die("--since wants e.g. 90m, 24h, 7d", 2);
  const start = Date.now() - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2] as "m" | "h" | "d"];
  const all = readJobs();
  const jobs = all.filter((j) => Date.parse(j.at) >= start);
  const ids = [...new Set(jobs.flatMap((j) => j.agents.map((c) => c.id)))];
  const logs = new Map((ids.length ? usage(ids.flatMap((id) => ["--agent", id])) : []).map((a) => [a.id, a]));
  const lost = new Set<string>();

  console.log(`jobs added in the last ${since}: ${jobs.length}`);
  for (const job of jobs) {
    const models: Record<string, Tokens> = {};
    let minutes = 0;
    const missing = new Set<string>();
    for (const claim of job.agents) {
      const p = logs.get(claim.id)?.parts.find((p) => p.part === claim.part);
      if (!p) {
        missing.add(claim.id.slice(0, 7));
        continue;
      }
      collect(models, p, claim.share);
      minutes += (claim.share * (Date.parse(p.last) - Date.parse(p.first))) / 60e3;
    }
    missing.forEach((id) => lost.add(id));
    console.log(
      `${job.job}  ${job.kind}  cost ${missing.size ? "unknown" : dollars(cost(models))}  minutes ${minutes.toFixed(1)}` +
        `  tests-kept ${job.testsKept}  tests-changed ${job.testsChanged}  rounds ${job.rounds}  lines ${job.lines}`,
    );
    for (const id of missing) console.log(`    no log for agent ${id}`);
    for (const [model, t] of Object.entries(models)) console.log(row(model, t));
  }
  for (const kind of KINDS) {
    const n = jobs.filter((j) => j.kind === kind).length;
    if (n > 0 && n < 10) console.log(`${kind}: ${n} jobs, too few jobs to compare`);
  }

  console.log(`\nin no job (tokens of the last ${since}):`);
  const total: Record<string, Tokens> = {};
  const sessions = new Set([...logs.values()].map((a) => a.session));
  for (const a of usage(["--since", since])) {
    const models: Record<string, Tokens> = {};
    const rest: string[] = [];
    for (const p of a.parts) {
      const free = 1 - claimed(all, a.id, p.part);
      if (free <= 1e-9) continue;
      collect(models, p, free);
      collect(total, p, free);
      rest.push(free < 1 - 1e-9 ? `${p.part}@${+free.toFixed(3)}` : `${p.part}`);
    }
    if (!rest.length) continue;
    sessions.add(a.session);
    const some = all.some((j) => j.agents.some((c) => c.id === a.id)) ? `  only part ${rest.join(",")}` : "";
    console.log(`${a.id.slice(0, 7)}  ${a.type ?? "?"}  cost ${dollars(cost(models))}${some}  ${a.description}`);
    for (const [model, t] of Object.entries(models)) console.log(row(model, t));
  }
  console.log(Object.keys(total).length ? `total in no job: cost ${dollars(cost(total))}` : "none");

  const orchestrator: Record<string, Tokens> = {};
  const mains = usage(["--main", "--since", since]).filter((a) => sessions.has(a.id));
  for (const a of mains) collect(orchestrator, a, 1);
  console.log(
    `\nnot in the numbers above: the orchestrator's own session; ` +
      (mains.length ? `${mains.length} that started these workers, last ${since}: cost ${dollars(cost(orchestrator))}` : "none logged"),
  );

  for (const model of unpriced) console.error(`job-score: no price for ${model} (fill in ${priceFile})`);
  for (const id of lost) console.error(`job-score: no log for agent ${id}`);
  if (unpriced.size || lost.size) process.exitCode = 1;
}

function main(): void {
  const text = { type: "string" } as const;
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        agent: { type: "string", multiple: true }, kind: text, gate: text, note: text, since: text,
        "tests-kept": text, "tests-changed": text, rounds: text, lines: text, help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    die((e as Error).message, 2);
  }
  const { values, positionals: [command, name, ...extra] } = parsed;
  if (command === "add" && name && !extra.length && !values.help) add(name, values as Record<string, string>);
  else if (command === "report" && !name && !values.help) report(values.since ?? "7d");
  else {
    console.log(readFileSync(import.meta.path, "utf8").split("\n").slice(1, 12).join("\n"));
    process.exit(2);
  }
}

main();
