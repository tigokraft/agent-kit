// work-run internals: argument parsing, catalog/suggest/runs subcommands, provider dispatch, cool-down and fallback.
// Kept separate from work-run.ts so tests can drive it without a TTY.
import { resolveRepoRoot } from "../kb/src/store.ts";
import { allowFromTest } from "../kb/src/workers/allowlist.ts";
import { loadCatalog } from "../kb/src/workers/catalog.ts";
import { detectAll, getProvider } from "../kb/src/workers/providers/index.ts";
import { appendRun, cooldownUntil, readRuns } from "../kb/src/workers/runs.ts";
import { suggest } from "../kb/src/workers/suggest.ts";
import type { Effort, Mode, Provider, RunResult, RunStatus } from "../kb/src/workers/types.ts";
import {
  DEFAULT_TIMEOUT_S,
  MAX_DIFF_CHARS,
  changedBetween,
  changedReport,
  cleanResponse,
  codePrompt,
  ensureWorktree,
  git,
  reviewPrompt,
  snapshot,
  type FileState,
} from "./agy-run-lib.ts";

export { DEFAULT_TIMEOUT_S };

const VALID_MODES: ReadonlySet<string> = new Set(["code", "review", "extract"]);
const VALID_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);
const FALLBACK_STATUSES: ReadonlySet<RunStatus> = new Set(["quota", "unavailable", "auth"]);

export interface WorkOptions {
  provider: string;
  model?: string;
  effort?: Effort;
  mode: Mode;
  kind: string;
  dir?: string;
  worktree?: string;
  continue?: string;
  timeout: number;
  test?: string;
  fallback: string[];
  force: boolean;
  base?: string;
  noDiff: boolean;
  suggest?: string;
  detect: boolean;
  runs?: number;
}

export interface WorkRunOutput {
  code: number;
  stdout: string;
  stderr: string;
}

const VALUE_FLAGS = new Set([
  "provider",
  "model",
  "effort",
  "mode",
  "kind",
  "dir",
  "worktree",
  "continue",
  "timeout",
  "test",
  "fallback",
  "base",
  "suggest",
]);
const BOOL_FLAGS = new Set(["force", "no-diff", "detect"]);

/** Parse CLI arguments for work-run, returning options or `{ error }` for exit code 2. */
export function parseWorkArgs(args: string[]): WorkOptions | { error: string } {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  let runsLimit: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) return { error: `unexpected argument "${a}"` };
    const name = a.slice(2);

    if (name === "runs") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        const n = Number(next);
        if (!Number.isInteger(n) || n <= 0) return { error: "--runs must be a positive integer" };
        runsLimit = n;
        i++;
      } else {
        runsLimit = 20;
      }
      continue;
    }

    if (BOOL_FLAGS.has(name)) {
      bools.add(name);
    } else if (VALUE_FLAGS.has(name)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) return { error: `--${name} needs a value` };
      values.set(name, v);
    } else {
      return { error: `unknown flag --${name}` };
    }
  }

  const infoModes = [bools.has("detect"), values.has("suggest"), runsLimit !== undefined].filter(Boolean).length;
  if (infoModes > 1) return { error: "--detect, --suggest, and --runs cannot be combined" };

  const modeRaw = values.get("mode") ?? "code";
  if (!VALID_MODES.has(modeRaw)) return { error: `--mode must be one of: code, review, extract` };
  const mode = modeRaw as Mode;

  const effortRaw = values.get("effort");
  if (effortRaw !== undefined && !VALID_EFFORTS.has(effortRaw)) {
    return { error: `--effort must be one of: low, medium, high, xhigh` };
  }
  const effort = effortRaw as Effort | undefined;

  const timeoutRaw = values.get("timeout");
  const timeout = timeoutRaw !== undefined ? Number(timeoutRaw) : DEFAULT_TIMEOUT_S;
  if (!Number.isFinite(timeout) || timeout <= 0) return { error: "--timeout must be a positive number of seconds" };

  const provider = values.get("provider") ?? "agy";
  const fallbackRaw = values.get("fallback");
  let fallback: string[] = [];
  if (fallbackRaw !== undefined) {
    fallback = fallbackRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (fallback.length === 0) return { error: "--fallback needs at least one provider name" };
  }

  if (runsLimit === undefined && !bools.has("detect") && !values.has("suggest")) {
    for (const p of [provider, ...fallback]) {
      try {
        getProvider(p);
      } catch (e) {
        return { error: (e as Error).message };
      }
    }
  }

  const kind = values.get("kind") ?? mode;
  if (!kind.trim()) return { error: "--kind cannot be empty" };

  return {
    provider,
    model: values.get("model"),
    effort,
    mode,
    kind,
    dir: values.get("dir"),
    worktree: values.get("worktree"),
    continue: values.get("continue"),
    timeout,
    test: values.get("test"),
    fallback,
    force: bools.has("force"),
    base: values.get("base"),
    noDiff: bools.has("no-diff"),
    suggest: values.get("suggest"),
    detect: bools.has("detect"),
    runs: runsLimit,
  };
}

export function workStatusLine(
  status: RunStatus | "cooling_down",
  mode: Mode,
  provider: string,
  model: string,
  seconds: number,
  tokens?: { input: number; output: number },
): string {
  const tok = tokens ? ` · tokens in ${tokens.input} out ${tokens.output}` : "";
  return `STATUS: ${status} · ${mode} · ${provider}/${model} · ${seconds}s${tok}`;
}

export function workConversationLine(id: string, provider: string, worktree?: string): string {
  const wt = worktree ? ` --worktree ${worktree}` : "";
  return `CONVERSATION: ${id}  (follow-up: work-run --provider ${provider} --continue ${id}${wt})`;
}

function buildPrompt(o: WorkOptions, cwd: string, shellCapable: boolean, brief: string): string {
  if (o.mode === "extract") return brief;
  if (o.mode === "review") {
    let diff: string | null = null;
    if (!o.noDiff) {
      diff = git(cwd, "diff", o.base ?? "HEAD").stdout;
      if (diff.length > MAX_DIFF_CHARS) diff = diff.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated]";
      if (!diff.trim()) diff = "(no changes)";
    }
    return reviewPrompt(brief, diff);
  }
  const base = codePrompt(brief);
  if (shellCapable && o.test) {
    return `${base}\n\nNote: this worker has allowlisted shell access for testing: ${o.test}`;
  }
  return base;
}

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  if (env === process.env) return fn();
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(env)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function runDetect(o: WorkOptions): Promise<WorkRunOutput> {
  const repoRoot = resolveRepoRoot(o.dir ?? process.cwd()) ?? undefined;
  const { entries, warnings } = loadCatalog(repoRoot);
  const detected = await detectAll();
  const lines = detected.map((d) => {
    const ids = entries.filter((e) => e.provider === d.name).map((e) => e.id);
    const status = d.available ? `available${d.version ? ` (${d.version})` : ""}` : "unavailable";
    const enabled = d.available
      ? ids.length ? ids.join(", ") : "none"
      : `none (catalog: ${ids.length ? ids.join(", ") : "none"})`;
    return `${d.name}: ${status} · enables: ${enabled}`;
  });
  return { code: 0, stdout: lines.join("\n"), stderr: warnings.join("\n") };
}

async function runSuggest(o: WorkOptions): Promise<WorkRunOutput> {
  const repoRoot = resolveRepoRoot(o.dir ?? process.cwd()) ?? undefined;
  const { entries, warnings } = loadCatalog(repoRoot);
  const detected = await detectAll();
  const available: Record<string, boolean> = {};
  for (const d of detected) available[d.name] = d.available;

  const ranked = suggest(o.suggest!, {
    mode: o.mode,
    catalog: entries,
    runs: readRuns(),
    available,
    now: new Date(),
  });
  if (ranked.length === 0) {
    return { code: 0, stdout: "No matching workers.", stderr: warnings.join("\n") };
  }
  const idWidth = Math.max(2, ...ranked.map((r) => r.entry.id.length));
  const lines = [
    `${"ID".padEnd(idWidth)}  SCORE  REASON`,
    ...ranked.map((r) => `${r.entry.id.padEnd(idWidth)}  ${String(r.score).padStart(5)}  ${r.reason}`),
  ];
  return { code: 0, stdout: lines.join("\n"), stderr: warnings.join("\n") };
}

function runListRuns(limit: number): WorkRunOutput {
  const runs = readRuns(limit);
  if (runs.length === 0) return { code: 0, stdout: "No runs recorded.", stderr: "" };
  const lines = runs.map((r) => {
    const effort = r.effort ? `/${r.effort}` : "";
    const note = r.note ? ` · ${r.note}` : "";
    return `${r.ts} · ${r.status} · ${r.kind} (${r.mode}) · ${r.provider}/${r.model}${effort} · ${r.durationS}s · tokens in ${r.tokensIn} out ${r.tokensOut} · changed ${r.changedFiles} · fixups ${r.fixups}${note}`;
  });
  return { code: 0, stdout: lines.join("\n"), stderr: "" };
}

interface AttemptInfo {
  provider: string;
  status: RunStatus | "cooling_down";
}

/** Execute work-run CLI flow, returning exit code (0 ok, 1 failed, 2 usage, 3 cooling down or unavailable) and output. */
export async function run(
  args: string[],
  brief: string,
  env: Record<string, string | undefined> = process.env,
): Promise<WorkRunOutput> {
  return withEnv(env, async () => {
    const usage = (m: string): WorkRunOutput => ({ code: 2, stdout: "", stderr: `work-run: ${m}` });
    const o = parseWorkArgs(args);
    if ("error" in o) return usage(o.error);

    if (o.detect) return runDetect(o);
    if (o.suggest !== undefined) return runSuggest(o);
    if (o.runs !== undefined) return runListRuns(o.runs);

    if (!brief) return usage("empty brief on stdin");

    const root = git(o.dir ?? process.cwd(), "rev-parse", "--show-toplevel").stdout.trim();
    if (!root) return usage("not inside a git repo");

    let cwd = root;
    if (o.worktree) {
      const wt = ensureWorktree(root, o.worktree);
      if ("error" in wt) return usage(wt.error);
      cwd = wt.cwd;
    }

    const chain = [o.provider, ...o.fallback.filter((p) => p !== o.provider)];
    const before = o.mode === "code" ? snapshot(cwd) : new Map<string, FileState>();
    const attempts: AttemptInfo[] = [];

    let lastRes: RunResult | null = null;
    let lastAfter: Map<string, FileState> = before;
    let lastChanged: string[] = [];
    let lastCooldown: { provider: string; until: Date } | null = null;

    for (let i = 0; i < chain.length; i++) {
      const providerName = chain[i];
      const now = new Date();
      const cd = o.force ? null : cooldownUntil(providerName, now);
      if (cd !== null) {
        lastCooldown = { provider: providerName, until: cd };
        attempts.push({ provider: providerName, status: "cooling_down" });
        if (i < chain.length - 1) continue;
        break;
      }

      const provider: Provider = getProvider(providerName);
      const allow =
        o.mode === "code" && provider.capabilities.shell
          ? o.test
            ? allowFromTest(o.test)
            : []
          : undefined;
      const prompt = buildPrompt(o, cwd, provider.capabilities.shell, brief);

      const res = await provider.run({
        prompt,
        mode: o.mode,
        cwd,
        model: i === 0 ? o.model : undefined,
        effort: o.effort,
        timeoutS: o.timeout,
        resume: i === 0 ? o.continue : undefined,
        ...(allow !== undefined ? { allow } : {}),
      });

      const after = o.mode === "code" ? snapshot(cwd) : new Map<string, FileState>();
      const changed = o.mode === "code" ? changedBetween(before, after) : [];

      appendRun({
        ts: new Date().toISOString(),
        kind: o.kind,
        provider: res.provider,
        model: res.model,
        ...(o.effort ? { effort: o.effort } : {}),
        mode: o.mode,
        status: res.status,
        durationS: Number(res.durationS.toFixed(2)),
        tokensIn: res.tokens.input,
        tokensOut: res.tokens.output,
        changedFiles: changed.length,
        fixups: o.continue ? 1 : 0,
        repo: root,
        ...(res.error ? { note: res.error } : {}),
      });

      attempts.push({ provider: res.provider, status: res.status });
      lastRes = res;
      lastAfter = after;
      lastChanged = changed;

      if (res.status === "ok") {
        const lines = [
          workStatusLine("ok", o.mode, res.provider, res.model, Math.round(res.durationS), res.tokens),
        ];
        if (res.conversationId) lines.push(workConversationLine(res.conversationId, res.provider, o.worktree));
        if (o.worktree) lines.push(`WORKTREE: .worktrees/${o.worktree} (branch agy/${o.worktree})`);
        if (o.mode === "code") lines.push(changedReport(cwd, changed, after));
        if (attempts.length > 1) {
          lines.push(`FALLBACK: ${attempts.map((a) => `${a.provider} (${a.status})`).join(" -> ")}`);
        }
        lines.push("");
        const response = cleanResponse(res.text);
        if (response) lines.push(response);
        else if (res.error) lines.push(res.error);
        return { code: 0, stdout: lines.join("\n"), stderr: "" };
      }

      if (FALLBACK_STATUSES.has(res.status) && i < chain.length - 1) {
        continue;
      }
      break;
    }

    if (!lastRes && lastCooldown) {
      const lines = [
        workStatusLine("cooling_down", o.mode, lastCooldown.provider, o.model ?? "default", 0),
        "",
        `provider "${lastCooldown.provider}" is cooling down until ${lastCooldown.until.toISOString()} (pass --force to override)`,
      ];
      return { code: 3, stdout: lines.join("\n"), stderr: "" };
    }

    if (lastCooldown && lastRes && FALLBACK_STATUSES.has(lastRes.status)) {
      const lines = [
        workStatusLine(lastRes.status, o.mode, lastRes.provider, lastRes.model, Math.round(lastRes.durationS), lastRes.tokens),
      ];
      if (attempts.length > 1) {
        lines.push(`FALLBACK: ${attempts.map((a) => `${a.provider} (${a.status})`).join(" -> ")}`);
      }
      lines.push(
        "",
        `provider "${lastCooldown.provider}" is cooling down until ${lastCooldown.until.toISOString()} (pass --force to override)`,
      );
      return { code: 3, stdout: lines.join("\n"), stderr: "" };
    }

    const res = lastRes!;
    const lines = [
      workStatusLine(res.status, o.mode, res.provider, res.model, Math.round(res.durationS), res.tokens),
    ];
    if (res.conversationId) lines.push(workConversationLine(res.conversationId, res.provider, o.worktree));
    if (o.worktree) lines.push(`WORKTREE: .worktrees/${o.worktree} (branch agy/${o.worktree})`);
    if (o.mode === "code" && lastChanged.length > 0) lines.push(changedReport(cwd, lastChanged, lastAfter));
    if (attempts.length > 1) {
      lines.push(`FALLBACK: ${attempts.map((a) => `${a.provider} (${a.status})`).join(" -> ")}`);
    }
    lines.push("", res.error || `${res.provider} ${res.status}`);
    const exitCode = res.status === "unavailable" ? 3 : 1;
    return { code: exitCode, stdout: lines.join("\n"), stderr: "" };
  });
}
