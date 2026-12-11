// agy-run internals: argument parsing, prompts, change detection and report formatting.
// Kept separate from agy-run.ts so the tests can drive it without a TTY.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_MODEL = "gemini-4-hydrogen-medium";
export const DEFAULT_TIMEOUT_S = 900;
export const MAX_DIFF_CHARS = 300_000;

export interface Options {
  model: string;
  dir?: string;
  worktree?: string;
  continue?: string;
  timeout: number;
  review: boolean;
  base?: string;
  noDiff: boolean;
}

const VALUE_FLAGS = ["model", "dir", "worktree", "continue", "timeout", "base"];
const BOOL_FLAGS = ["review", "no-diff"];

/** Returns the options, or {error} for a usage error (exit 2). */
export function parseArgs(args: string[], env: Record<string, string | undefined> = {}): Options | { error: string } {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) return { error: `unexpected argument "${a}"` };
    const name = a.slice(2);
    if (BOOL_FLAGS.includes(name)) flags.set(name, true);
    else if (VALUE_FLAGS.includes(name)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) return { error: `--${name} needs a value` };
      flags.set(name, v);
    } else return { error: `unknown flag --${name}` };
  }
  const s = (n: string) => (typeof flags.get(n) === "string" ? (flags.get(n) as string) : undefined);
  const timeout = Number(s("timeout") ?? DEFAULT_TIMEOUT_S);
  if (!Number.isFinite(timeout) || timeout <= 0) return { error: "--timeout must be a positive number of seconds" };
  const review = flags.has("review");
  if (review && s("worktree")) return { error: "--review and --worktree cannot be combined" };
  return {
    model: s("model") ?? env.AGY_RUN_MODEL ?? DEFAULT_MODEL,
    dir: s("dir"),
    worktree: s("worktree"),
    continue: s("continue"),
    timeout,
    review,
    base: s("base"),
    noDiff: flags.has("no-diff"),
  };
}

const REPORT_FORMAT = `Finish with exactly this report (plain text, no markdown links):
SUMMARY: one or two sentences
FILES:
- path: what changed
QUESTIONS: none, or the decisions you need (do not guess)
NOTES: none, or risks and follow-ups`;

export function codePrompt(brief: string): string {
  return `${brief}

---
Rules for this run (headless agy):
- Edit files in the current directory only as the brief says. You CANNOT run shell commands, tests or git here (they are auto-denied): do not try, and do not commit.
- If the brief leaves a product, design or API decision open, do not pick one: do the unambiguous parts and list the question.
${REPORT_FORMAT}`;
}

export function reviewPrompt(brief: string, diff: string | null): string {
  return `${brief}

---
Rules for this run (headless agy, read-only review):
- Do not edit any file. Read what you need.
- Report concrete findings, one per line: [severity] file:line — what goes wrong — suggested fix. Skip style nits. Say explicitly if nothing serious is found.
- End with a line: VERDICT: ok | fix-first
${diff === null ? "" : `\nChanges under review (git diff):\n\`\`\`diff\n${diff}\n\`\`\`\n`}`;
}

/** Drop markdown links to file:// URLs (keep the link text) to save tokens. */
export function cleanResponse(text: string): string {
  return text.replace(/\[([^\]]*)\]\(file:\/\/[^)]*\)/g, "$1").trim();
}

// ---- git helpers ------------------------------------------------------------------------------

export const git = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });

export interface FileState {
  status: string; // porcelain XY
  hash: string; // sha1 of content, or "deleted"
}

/** Dirty files (tracked changes + untracked) with a content hash, to tell what a run changed. */
export function snapshot(cwd: string): Map<string, FileState> {
  const out = new Map<string, FileState>();
  const r = git(cwd, "status", "--porcelain=v1", "-z", "-uall");
  if (r.status !== 0) return out;
  const parts = r.stdout.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const status = e.slice(0, 2);
    const path = e.slice(3);
    if (status[0] === "R" || status[0] === "C") i++; // skip the "from" path
    const abs = join(cwd, path);
    let hash = "deleted";
    try {
      if (existsSync(abs)) hash = createHash("sha1").update(readFileSync(abs)).digest("hex");
    } catch {}
    out.set(path, { status, hash });
  }
  return out;
}

/** Files whose state differs between two snapshots (new, modified again, deleted, or no longer dirty). */
export function changedBetween(before: Map<string, FileState>, after: Map<string, FileState>): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter((p) => before.get(p)?.hash !== after.get(p)?.hash).sort();
}

function lineCount(abs: string): number {
  try {
    const t = readFileSync(abs, "utf8");
    return t === "" ? 0 : t.split("\n").length - (t.endsWith("\n") ? 1 : 0);
  } catch {
    return 0;
  }
}

/** `CHANGED (N):` + git diff --stat for tracked files + `path (new, N lines)` for untracked ones. */
export function changedReport(cwd: string, files: string[], after: Map<string, FileState>): string {
  if (!files.length) return "CHANGED: none";
  const untracked = files.filter((f) => after.get(f)?.status === "??");
  const tracked = files.filter((f) => !untracked.includes(f));
  const lines = [`CHANGED (${files.length}):`];
  if (tracked.length) {
    const stat = git(cwd, "diff", "HEAD", "--stat", "--", ...tracked).stdout.replace(/\s+$/, "");
    if (stat) lines.push(stat);
  }
  for (const f of untracked) lines.push(` ${f} (new, ${lineCount(join(cwd, f))} lines)`);
  return lines.join("\n");
}

export const WORKTREE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** Create (or reuse) <root>/.worktrees/<name> on branch <prefix>/<name> (prefix "agy" for agy-run, "work" for work-run). */
export function ensureWorktree(root: string, name: string, prefix = "agy"): { cwd: string } | { error: string } {
  if (!WORKTREE_NAME_RE.test(name) || name.includes("..")) {
    return { error: `invalid worktree name "${name}"` };
  }
  const cwd = join(root, ".worktrees", name);
  if (existsSync(cwd)) return { cwd };
  const exclude = join(git(root, "rev-parse", "--git-common-dir").stdout.trim(), "info", "exclude");
  const abs = exclude.startsWith("/") ? exclude : join(root, exclude);
  if (!readFileSync(abs, { encoding: "utf8", flag: "a+" }).includes(".worktrees/")) appendFileSync(abs, "\n.worktrees/\n");
  let r = git(root, "worktree", "add", "-q", "-b", `${prefix}/${name}`, cwd);
  if (r.status !== 0 && /already exists/.test(r.stderr)) r = git(root, "worktree", "add", "-q", cwd, `${prefix}/${name}`);
  if (r.status !== 0) return { error: `worktree failed: ${r.stderr}` };
  return { cwd };
}

/** Branch checked out in a worktree directory (what the report prints), or `fallback` when git cannot say. */
export function worktreeBranch(cwd: string, fallback: string): string {
  const r = git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  const b = r.status === 0 ? r.stdout.trim() : "";
  return b && b !== "HEAD" ? b : fallback;
}

// ---- agy ---------------------------------------------------------------------------------------

export interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  denied_actions?: { action?: string; display_name?: string }[];
}

export function agyArgs(o: Options, prompt: string): string[] {
  return [
    "--model",
    o.model,
    "--mode",
    o.review ? "plan" : "accept-edits",
    "--output-format",
    "json",
    "--print-timeout",
    `${o.timeout}s`,
    ...(o.continue ? ["--conversation", o.continue] : []),
    "-p",
    prompt,
  ];
}

export function statusLine(ok: boolean, o: Options, seconds: number, usage?: AgyResult["usage"]): string {
  const kind = o.review ? "review" : "code";
  const tokens = usage ? ` · agy tokens in ${usage.input_tokens ?? 0} out ${usage.output_tokens ?? 0}` : "";
  return `STATUS: ${ok ? "ok" : "failed"} · ${kind} · ${o.model} · ${seconds}s${tokens}`;
}

export function conversationLine(id: string, o: Options): string {
  return `CONVERSATION: ${id}  (follow-up: agy-run --continue ${id}${o.worktree ? ` --worktree ${o.worktree}` : ""})`;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The whole agy-run: returns what to print and the exit code (0 ok, 1 agy failed, 2 usage error). */
export async function run(args: string[], brief: string, env: Record<string, string | undefined>): Promise<RunResult> {
  const usage = (m: string): RunResult => ({ code: 2, stdout: "", stderr: `agy-run: ${m}` });
  const o = parseArgs(args, env);
  if ("error" in o) return usage(o.error);
  if (!brief) return usage("empty brief on stdin");

  const root = git(o.dir ?? process.cwd(), "rev-parse", "--show-toplevel").stdout.trim();
  if (!root) return usage("not inside a git repo");

  let cwd = root;
  if (o.worktree) {
    const wt = ensureWorktree(root, o.worktree);
    if ("error" in wt) return usage(wt.error);
    cwd = wt.cwd;
  }

  let prompt: string;
  if (o.review) {
    let diff: string | null = null;
    if (!o.noDiff) {
      diff = git(cwd, "diff", o.base ?? "HEAD").stdout;
      if (diff.length > MAX_DIFF_CHARS) diff = diff.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated]";
      if (!diff.trim()) diff = "(no changes)";
    }
    prompt = reviewPrompt(brief, diff);
  } else prompt = codePrompt(brief);

  const before = o.review ? new Map<string, FileState>() : snapshot(cwd);
  const started = Date.now();
  let out = "";
  let err = "";
  let exit = 0;
  try {
    const proc = Bun.spawn([env.AGY_BIN || "agy", ...agyArgs(o, prompt)], {
      cwd,
      env: env as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: (o.timeout + 120) * 1000,
    });
    [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  } catch (e) {
    err = (e as Error).message;
    exit = 127;
  }
  const seconds = Math.round((Date.now() - started) / 1000);

  let res: AgyResult | null = null;
  try {
    res = JSON.parse(out) as AgyResult;
  } catch {}
  if (!res || res.status !== "SUCCESS") {
    const reason = res ? `agy ${res.status ?? "error"}: ${String(res.response ?? err).slice(0, 500)}` : `agy exit ${exit}: ${(err || out).slice(0, 500)}`;
    const lines = [statusLine(false, o, seconds)];
    if (res?.conversation_id) lines.push(conversationLine(res.conversation_id, o));
    lines.push("", reason);
    return { code: 1, stdout: lines.join("\n"), stderr: "" };
  }

  const lines = [statusLine(true, o, seconds, res.usage)];
  if (res.conversation_id) lines.push(conversationLine(res.conversation_id, o));
  if (o.worktree) lines.push(`WORKTREE: .worktrees/${o.worktree} (branch agy/${o.worktree})`);
  if (!o.review) {
    const after = snapshot(cwd);
    lines.push(changedReport(cwd, changedBetween(before, after), after));
  }
  const denied = [...new Set((res.denied_actions ?? []).map((d) => d.display_name || d.action || "?"))];
  if (denied.length) lines.push(`DENIED: ${denied.join(", ")}`);
  lines.push("");
  const response = cleanResponse(res.response ?? "");
  if (response) lines.push(response);
  else {
    // agy produced no text (denied tool, timeout with partial output): show what it did say
    if (err.trim()) lines.push(err.trim());
    lines.push(out.trim());
  }
  return { code: 0, stdout: lines.join("\n"), stderr: "" };
}
