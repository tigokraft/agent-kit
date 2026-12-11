// Token-cost benchmark for KB v2 lookup tasks (phase 6). Deterministic proxy, no LLM:
//   baseline = what an agent WITHOUT the KB reads to answer: a grep over the repo (capped like the Grep tool) plus
//              whole-file Reads (capped at 2000 lines like the Read tool) of the files it must open.
//   v2       = the real kb tool output (outline/def/callers/importers/search, default budgets) plus only the line
//              range of the target definition, when the task needs the code itself.
// A v2 answer that misses the expected facts counts as a failure and then costs baseline + v2 (the agent wasted the
// lookup and fell back). Tokens = chars / 4 (CHARS_PER_TOKEN); model output and reasoning are NOT counted.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { CHARS_PER_TOKEN } from "./code/budget.ts";
import { codeIndexFor } from "./code/index.ts";
import { renderCallers, renderDef, renderImporters, renderOutline, renderSearchWithCode } from "./format.ts";
import { openKb, storesFor, type KbStore } from "./store.ts";

export const GREP_LINE_CAP = 250; // Grep tool default head_limit
export const READ_LINE_CAP = 2000; // Read tool default

export type TaskKind = "def" | "callers" | "importers" | "outline" | "concept";

export interface Task {
  id: string;
  repo: string;
  kind: TaskKind;
  /** Symbol name (def/callers/outline), repo-relative path (importers) or keywords (concept). */
  target: string;
  /** Outline tasks: the file to get an overview of (target is a def name the overview must show). */
  file?: string;
  /** Substrings the v2 answer must contain to count as correct. */
  expect: string[];
  question: string;
}

export interface TaskResult {
  id: string;
  kind: TaskKind;
  repo: string;
  baseline: number;
  /** Cost for an agent that greps and reads line ranges instead of whole files. */
  disciplined: number;
  v2: number;
  ok: boolean;
  /** Tokens charged to the v2 route: v2 when ok, else baseline + v2. */
  charged: number;
  reduction: number;
  /** Reduction against the disciplined baseline. */
  reductionDisciplined: number;
  missing: string[];
}

export const tokens = (s: string): number => Math.ceil(s.length / CHARS_PER_TOKEN);

const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git", ".kb", ".worktrees", ".orchestrate", ".svelte-kit", "coverage", "grammars"]);
const SRC = /\.(ts|tsx|js|jsx|mjs|svelte|astro|go|rs|md)$/;

export function sourceFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) sourceFiles(root, p, out);
    else if (SRC.test(name) && !name.endsWith(".d.ts") && st.size < 2_000_000) out.push(relative(root, p));
  }
  return out.sort();
}

export interface GrepResult {
  text: string;
  /** Files with hits, most hits first. */
  files: { path: string; hits: number }[];
}

/** `grep -rn` (word or substring match), output capped at GREP_LINE_CAP lines. */
export function grep(root: string, patterns: string[], opts: { word?: boolean; ignoreCase?: boolean } = {}): GrepResult {
  const flags = opts.ignoreCase ? "i" : "";
  const res = patterns.map((p) => new RegExp(opts.word ? `\\b${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b` : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags));
  const lines: string[] = [];
  const counts = new Map<string, number>();
  for (const f of sourceFiles(root)) {
    const text = readFileSync(join(root, f), "utf8").split("\n");
    text.forEach((l, i) => {
      if (res.some((r) => r.test(l))) {
        lines.push(`${f}:${i + 1}:${l}`);
        counts.set(f, (counts.get(f) ?? 0) + 1);
      }
    });
  }
  return {
    text: lines.slice(0, GREP_LINE_CAP).join("\n"),
    files: [...counts].map(([path, hits]) => ({ path, hits })).sort((a, b) => b.hits - a.hits || (a.path < b.path ? -1 : 1)),
  };
}

/** Whole-file Read, capped at READ_LINE_CAP lines. */
export function readWhole(root: string, file: string): string {
  return readFileSync(join(root, file), "utf8").split("\n").slice(0, READ_LINE_CAP).join("\n");
}

const V2_READ_LINES = 70; // the same read size the ranged baseline gets

function readRange(root: string, file: string, from: number, to: number): string {
  return readFileSync(join(root, file), "utf8").split("\n").slice(Math.max(0, from - 1), to).join("\n");
}

const isTest = (p: string) => /\.(test|spec)\.|\/test\//.test(p);

/** Tokens an agent without the KB spends on the task. */
export function baselineTokens(root: string, t: Task, defFile?: string): number {
  let spent = 0;
  if (t.kind === "importers") {
    const base = t.target.replace(/\.[a-z]+$/, "").split("/").pop()!;
    const g = grep(root, [`/${base}`, `./${base}`], {});
    spent += tokens(g.text);
    // it opens the importing files it cannot judge from the grep line alone: assume two
    for (const f of g.files.slice(0, 2)) spent += tokens(readWhole(root, f.path));
    return spent;
  }
  if (t.kind === "concept") {
    const g = grep(root, t.target.split(/\s+/), { ignoreCase: true });
    spent += tokens(g.text);
    for (const f of g.files.filter((x) => !isTest(x.path)).slice(0, 2)) spent += tokens(readWhole(root, f.path));
    return spent;
  }
  const g = grep(root, [t.target], { word: true });
  spent += tokens(g.text);
  const file = t.file ?? defFile;
  if (t.kind === "outline") return tokens(readWhole(root, t.file!)); // no grep: it opens the file to see what is in it
  if (t.kind === "callers") {
    // definition file + the three non-test files with the most hits
    const files = new Set<string>();
    if (file) files.add(file);
    for (const f of g.files.filter((x) => !isTest(x.path))) if (files.size < 4) files.add(f.path);
    for (const f of files) spent += tokens(readWhole(root, f));
    return spent;
  }
  if (file) spent += tokens(readWhole(root, file)); // def: opens the file that holds it
  return spent;
}

const WINDOW = 60;

function grepWindows(root: string, g: GrepResult, take: number, nonTest = true): string {
  const picks = g.files.filter((f) => !nonTest || !isTest(f.path)).slice(0, take);
  let out = "";
  for (const f of picks) {
    const first = g.text.split("\n").find((l) => l.startsWith(`${f.path}:`));
    const line = first ? Number(first.split(":")[1]) : 1;
    out += readRange(root, f.path, line - 10, line + WINDOW) + "\n";
  }
  return out;
}

/**
 * A disciplined agent without the KB: same grep, but ranged Reads (about 70 lines around the first hits) instead of
 * whole files. This is the honest comparison; the naive baseline is the upper bound.
 */
export function disciplinedTokens(root: string, t: Task): number {
  if (t.kind === "importers") {
    const base = t.target.replace(/\.[a-z]+$/, "").split("/").pop()!;
    return tokens(grep(root, [`/${base}`, `./${base}`], {}).text);
  }
  if (t.kind === "concept") {
    const g = grep(root, t.target.split(/\s+/), { ignoreCase: true });
    return tokens(g.text) + tokens(grepWindows(root, g, 2));
  }
  if (t.kind === "outline") {
    // `grep -n` of the declarations of the file: the cheap way to see its structure
    return tokens(readFileSync(join(root, t.file!), "utf8").split("\n").map((l, i) => `${i + 1}:${l}`).filter((l) => /^\d+:(export |async |function |class |interface |type |const |enum )/.test(l)).join("\n"));
  }
  const g = grep(root, [t.target], { word: true });
  if (t.kind === "callers") return tokens(g.text) + tokens(grepWindows(root, g, 3));
  // def / outline: it greps for the definition line and reads a window there
  const def = grep(root, [`function ${t.target}`, `const ${t.target}`, `class ${t.target}`], {});
  return tokens(g.text) + tokens(grepWindows(root, def, 1, false));
}

/** The v2 route: kb tool output plus the line range of the target def when the task needs the code. */
export async function v2Answer(store: KbStore, t: Task): Promise<{ text: string; defFile?: string }> {
  const root = store.root!;
  switch (t.kind) {
    case "def": {
      const out = await renderDef(store, t.target);
      const idx = await codeIndexFor(store);
      const hit = idx.defs(t.target)[0];
      const body = hit ? readRange(root, hit.path, hit.line, Math.min(hit.endLine, hit.line + V2_READ_LINES - 1)) : "";
      return { text: `${out}\n${body}`, defFile: hit?.path };
    }
    case "callers":
      return { text: await renderCallers(store, t.target, 1) };
    case "importers":
      return { text: await renderImporters(store, t.target) };
    case "outline":
      return { text: await renderOutline(store, t.file!), defFile: t.file };
    case "concept": {
      const hits = store.search({ query: t.target, limit: 5 }).map((hit) => ({ store, hit }));
      return { text: await renderSearchWithCode([store], store, hits, t.target, {}) };
    }
  }
}

export async function runTask(t: Task): Promise<TaskResult> {
  const kb = openKb(t.repo);
  const store = storesFor(kb, "repo")[0];
  try {
    const { text, defFile } = await v2Answer(store, t);
    const v2 = tokens(text);
    const baseline = baselineTokens(t.repo, t, defFile);
    const missing = t.expect.filter((e) => !text.includes(e));
    const ok = missing.length === 0;
    const disciplined = disciplinedTokens(t.repo, t);
    const charged = ok ? v2 : baseline + v2;
    const chargedD = ok ? v2 : disciplined + v2;
    return { id: t.id, kind: t.kind, repo: t.repo, baseline, disciplined, v2, ok, charged, reduction: 1 - charged / baseline, reductionDisciplined: 1 - chargedD / disciplined, missing };
  } finally {
    kb.repo?.close();
    kb.global.close();
  }
}

export interface Summary {
  tasks: TaskResult[];
  meanReduction: number;
  aggregateReduction: number;
  meanReductionDisciplined: number;
  aggregateReductionDisciplined: number;
  failures: number;
}

export function summarize(tasks: TaskResult[]): Summary {
  const b = tasks.reduce((n, t) => n + t.baseline, 0);
  const c = tasks.reduce((n, t) => n + t.charged, 0);
  const d = tasks.reduce((n, t) => n + t.disciplined, 0);
  const cd = tasks.reduce((n, t) => n + (t.ok ? t.v2 : t.disciplined + t.v2), 0);
  return {
    tasks,
    meanReduction: tasks.length ? tasks.reduce((n, t) => n + t.reduction, 0) / tasks.length : 0,
    aggregateReduction: b ? 1 - c / b : 0,
    meanReductionDisciplined: tasks.length ? tasks.reduce((n, t) => n + t.reductionDisciplined, 0) / tasks.length : 0,
    aggregateReductionDisciplined: d ? 1 - cd / d : 0,
    failures: tasks.filter((t) => !t.ok).length,
  };
}

export function formatReport(s: Summary): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const rows = s.tasks.map(
    (t) => `${t.id.padEnd(30)} ${t.kind.padEnd(9)} naive ${String(t.baseline).padStart(6)}  ranged ${String(t.disciplined).padStart(5)}  v2 ${String(t.v2).padStart(5)}  ${t.ok ? `${pct(t.reduction).padStart(6)} / ${pct(t.reductionDisciplined).padStart(6)}` : "FAILED"}${t.missing.length ? `  missing: ${t.missing.join(", ")}` : ""}`,
  );
  return [
    ...rows,
    "",
    `vs naive agent (whole-file reads):   mean ${pct(s.meanReduction)} · aggregate ${pct(s.aggregateReduction)}`,
    `vs ranged agent (grep + ~70 lines):  mean ${pct(s.meanReductionDisciplined)} · aggregate ${pct(s.aggregateReductionDisciplined)}`,
    `${s.failures} failed of ${s.tasks.length}`,
    "proxy: chars/4 of tool output and file reads; model output and reasoning not counted",
  ].join("\n");
}
