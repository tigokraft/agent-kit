// work-run internals: argument parsing, catalog/suggest/runs subcommands, provider dispatch, cool-down and fallback.
// Kept separate from work-run.ts so tests can drive it without a TTY.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveRepoRoot } from "../kb/src/store.ts";
import { allowFromTest } from "../kb/src/workers/allowlist.ts";
import { loadCatalog } from "../kb/src/workers/catalog.ts";
import { defaultFallback, defaultProvider } from "../kb/src/workers/config.ts";
import { detectAll, getProvider } from "../kb/src/workers/providers/index.ts";
import { appendRun, healthOf, readRuns, type ProviderHealth } from "../kb/src/workers/runs.ts";
import { suggest } from "../kb/src/workers/suggest.ts";
import type { Effort, Mode, Provider, RunResult, RunStatus } from "../kb/src/workers/types.ts";
import {
  DEFAULT_TIMEOUT_S,
  MAX_DIFF_CHARS,
  changedBetween,
  changedReport,
  cleanResponse,
  codePrompt,
  WORKTREE_NAME_RE,
  ensureWorktree,
  worktreeBranch,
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
  /** Save the brief and the report under <repo>/.orchestrate/<step>/ so any session or provider can resume. */
  step?: string;
  /** Write the verdict read from stdin ("pass" or "fail: why") to .orchestrate/<check>/check.md. */
  check?: string;
  /** List the steps under .orchestrate with their state. */
  steps: boolean;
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
  probe?: string | true;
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
  "step",
  "check",
]);
const BOOL_FLAGS = new Set(["force", "no-diff", "detect", "steps"]);

/** Parse CLI arguments for work-run, returning options or `{ error }` for exit code 2. */
export function parseWorkArgs(args: string[]): WorkOptions | { error: string } {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  let runsLimit: number | undefined;
  let probeTarget: string | true | undefined;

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

    if (name === "probe") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        probeTarget = next;
        i++;
      } else {
        probeTarget = true;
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

  const check = values.get("check");
  if (check !== undefined && (!WORKTREE_NAME_RE.test(check) || check.includes(".."))) {
    return { error: `invalid --check name "${check}"` };
  }
  const infoModes = [
    bools.has("detect"),
    bools.has("steps"),
    values.has("suggest"),
    runsLimit !== undefined,
    probeTarget !== undefined,
  ].filter(Boolean).length;
  if (infoModes > 1) return { error: "--detect, --steps, --suggest, --runs, and --probe cannot be combined" };

  if (typeof probeTarget === "string") {
    try {
      getProvider(probeTarget);
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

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

  // Empty = not given: run() resolves it from the worker config / installed CLIs (no vendor is hard-coded).
  const provider = values.get("provider") ?? "";
  const fallbackRaw = values.get("fallback");
  let fallback: string[] = [];
  if (fallbackRaw !== undefined) {
    fallback = fallbackRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (fallback.length === 0) return { error: "--fallback needs at least one provider name" };
  }

  if (runsLimit === undefined && !bools.has("detect") && !values.has("suggest") && probeTarget === undefined) {
    for (const p of [provider, ...fallback].filter(Boolean)) {
      try {
        getProvider(p);
      } catch (e) {
        return { error: (e as Error).message };
      }
    }
  }

  const kind = values.get("kind") ?? mode;
  if (!kind.trim()) return { error: "--kind cannot be empty" };

  const step = values.get("step");
  if (step !== undefined && (!WORKTREE_NAME_RE.test(step) || step.includes(".."))) {
    return { error: `invalid --step name "${step}"` };
  }

  const worktree = values.get("worktree");
  if (infoModes === 0 && mode === "code" && !worktree && check === undefined) {
    return { error: "code mode needs --worktree NAME" };
  }

  return {
    provider,
    model: values.get("model"),
    effort,
    mode,
    kind,
    dir: values.get("dir"),
    worktree,
    step,
    check,
    steps: bools.has("steps"),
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
    probe: probeTarget,
  };
}

export function workStatusLine(
  status: RunStatus | "cooling_down" | "blocked",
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

function readReviewDiff(cwd: string, o: WorkOptions): { diff: string | null } | { error: string } {
  if (o.noDiff) return { diff: null };
  const res = git(cwd, "diff", o.base ?? "HEAD");
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout).trim() || `git diff failed (exit ${res.status ?? "unknown"})`;
    return { error: msg };
  }
  let diff = res.stdout;
  if (diff.length > MAX_DIFF_CHARS) diff = diff.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated]";
  if (!diff.trim()) diff = "(no changes)";
  return { diff };
}

function buildPrompt(
  o: WorkOptions,
  shellCapable: boolean,
  brief: string,
  reviewDiff: string | null,
  allowed: string[] | undefined,
): string {
  if (o.mode === "extract") return brief;
  if (o.mode === "review") return reviewPrompt(brief, reviewDiff);
  const base = codePrompt(brief);
  if (shellCapable && o.test && allowed && allowed.length > 0) {
    return `${base}\n\nNote: this worker has allowlisted shell access for testing: ${allowed.join(", ")}`;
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

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** "edits shell resume" style label from the adapter's declared capabilities. */
function capsLabel(provider: string): string {
  const c = getProvider(provider).capabilities;
  const on = (["edits", "shell", "resume", "schema"] as const).filter((k) => c[k]);
  return on.length ? on.join(" ") : "read-only";
}

/** The work-run flags that select a catalog entry ("default" models are the provider's own default: no --model). */
function runFlags(e: { provider: string; model: string; effort?: string }): string {
  const model = e.model && e.model !== "default" ? ` --model ${e.model}` : "";
  const effort = e.effort ? ` --effort ${e.effort}` : "";
  return `--provider ${e.provider}${model}${effort}`;
}

function formatHealthLabel(h: ProviderHealth): string {
  if (h.state === "cooling") return h.until ? `cooling until ${h.until}` : "cooling";
  if (h.state === "blocked") return h.reason ? `blocked (${collapseSpaces(h.reason)})` : "blocked";
  return h.state;
}

async function runDetect(o: WorkOptions): Promise<WorkRunOutput> {
  const repoRoot = resolveRepoRoot(o.dir ?? process.cwd()) ?? undefined;
  const { entries, warnings } = loadCatalog(repoRoot);
  const detected = await detectAll();
  const runs = readRuns();
  const now = new Date();
  const lines = detected.map((d) => {
    const ids = entries.filter((e) => e.provider === d.name).map((e) => e.id);
    const status = d.available ? `available${d.version ? ` (${d.version})` : ""}` : "unavailable";
    const enabled = d.available
      ? ids.length ? ids.join(", ") : "none"
      : `none (catalog: ${ids.length ? ids.join(", ") : "none"})`;
    const health = formatHealthLabel(healthOf(d.name, runs, now));
    return `${d.name}: ${status} · enables: ${enabled} · health: ${health} · caps: ${capsLabel(d.name)}`;
  });
  let chosen: string;
  try {
    chosen = defaultProvider(repoRoot);
  } catch {
    chosen = "none (install a CLI or set one in $KB_HOME/workers/config.json)";
  }
  lines.push(`default provider: ${chosen}`);
  return { code: 0, stdout: lines.join("\n"), stderr: warnings.join("\n") };
}

async function runSuggest(o: WorkOptions): Promise<WorkRunOutput> {
  const repoRoot = resolveRepoRoot(o.dir ?? process.cwd()) ?? undefined;
  const { entries, warnings } = loadCatalog(repoRoot);
  const detected = await detectAll();
  const available: Record<string, boolean> = {};
  for (const d of detected) available[d.name] = d.available;

  const { options: ranked, excluded } = suggest(o.suggest!, {
    mode: o.mode,
    catalog: entries,
    runs: readRuns(),
    available,
    now: new Date(),
  });
  const excludedLine =
    excluded.length > 0
      ? `excluded: ${excluded.map((e) => `${e.provider} (${e.state}: ${collapseSpaces(e.reason)})`).join(", ")}`
      : null;
  if (ranked.length === 0) {
    const stdout = excludedLine ? `No matching workers.\n${excludedLine}` : "No matching workers.";
    return { code: 0, stdout, stderr: warnings.join("\n") };
  }
  const idWidth = Math.max(2, ...ranked.map((r) => r.entry.id.length));
  const lines = [
    `${"ID".padEnd(idWidth)}  SCORE  REASON  [CAPS]  FLAGS`,
    ...ranked.map(
      (r) =>
        `${r.entry.id.padEnd(idWidth)}  ${String(r.score).padStart(5)}  ${r.reason}  [${capsLabel(r.entry.provider)}]  ${runFlags(r.entry)}`,
    ),
    ...(excludedLine ? [excludedLine] : []),
  ];
  return { code: 0, stdout: lines.join("\n"), stderr: warnings.join("\n") };
}

const PROBE_PROMPT = 'Return {"ok": true}';
const PROBE_SCHEMA = {
  type: "object",
  required: ["ok"],
  properties: {
    ok: { type: "boolean" },
  },
};
const PROBE_TIMEOUT_S = 60;

async function runProbe(o: WorkOptions): Promise<WorkRunOutput> {
  const cwd = o.dir ?? process.cwd();
  const repo = resolveRepoRoot(cwd) ?? undefined;
  let targets: Provider[];

  if (typeof o.probe === "string") {
    const p = getProvider(o.probe);
    const det = await p.detect();
    if (!det.available) {
      return { code: 3, stdout: `${p.name} · unavailable · 0s · binary not available`, stderr: "" };
    }
    targets = [p];
  } else {
    const detected = await detectAll();
    targets = detected.filter((d) => d.available).map((d) => getProvider(d.name));
    if (targets.length === 0) {
      return { code: 0, stdout: "No available providers.", stderr: "" };
    }
  }

  const results = await Promise.all(
    targets.map(async (provider) => {
      const res = await provider.run({
        prompt: PROBE_PROMPT,
        mode: "extract",
        cwd,
        ...(o.model && typeof o.probe === "string" ? { model: o.model } : {}),
        effort: "low",
        schema: PROBE_SCHEMA,
        timeoutS: PROBE_TIMEOUT_S,
      });
      let status: RunStatus = res.status;
      let error = res.error;
      if (status === "ok") {
        const okVal =
          res.data && typeof res.data === "object" && !Array.isArray(res.data)
            ? (res.data as { ok?: unknown }).ok
            : undefined;
        if (okVal !== true) {
          status = "failed";
          error = error || (okVal === false ? "probe returned ok: false" : "probe response missing ok: true");
        }
      }
      return { res, status, error };
    }),
  );

  const lines: string[] = [];
  for (const { res, status, error } of results) {
    const note = error || (status !== "ok" ? `${res.provider} ${status}` : undefined);
    const durationS = Number(res.durationS.toFixed(2));
    appendRun({
      ts: new Date().toISOString(),
      kind: "probe",
      provider: res.provider,
      model: res.model,
      effort: "low",
      mode: "extract",
      status,
      durationS,
      tokensIn: res.tokens.input,
      tokensOut: res.tokens.output,
      changedFiles: 0,
      fixups: 0,
      ...(repo ? { repo } : {}),
      ...(note ? { note } : {}),
    });
    const errPart = note ? ` · ${collapseSpaces(note)}` : "";
    lines.push(`${res.provider} · ${status} · ${durationS}s${errPart}`);
  }

  return {
    code: results.some((r) => r.status === "ok") ? 0 : 1,
    stdout: lines.join("\n"),
    stderr: "",
  };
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
  status: RunStatus | "cooling_down" | "blocked";
}

interface SkippedProvider {
  provider: string;
  state: "cooling" | "blocked";
  until?: string;
  reason?: string;
}

function formatSkipMessage(skip: SkippedProvider): string {
  if (skip.state === "cooling") {
    return `provider "${skip.provider}" is cooling down until ${skip.until} (pass --force to override)`;
  }
  const reason = skip.reason ? `: ${collapseSpaces(skip.reason)}` : "";
  return `provider "${skip.provider}" is blocked${reason} (pass --force to override, or --probe ${skip.provider})`;
}

/** Step files live in <repo>/.orchestrate/<step>/ (brief.md, report.md); git-ignored through .git/info/exclude. */
function saveStep(o: WorkOptions, brief: string, out: WorkRunOutput): void {
  const root = git(o.dir ?? process.cwd(), "rev-parse", "--show-toplevel").stdout.trim();
  if (!root || !o.step) return;
  const dir = join(root, ".orchestrate", o.step);
  mkdirSync(dir, { recursive: true });
  const common = git(root, "rev-parse", "--git-common-dir").stdout.trim();
  const exclude = join(common.startsWith("/") ? common : join(root, common), "info", "exclude");
  mkdirSync(join(exclude, ".."), { recursive: true });
  if (!readFileSync(exclude, { encoding: "utf8", flag: "a+" }).includes(".orchestrate/")) appendFileSync(exclude, "\n.orchestrate/\n");
  writeFileSync(join(dir, "brief.md"), brief.endsWith("\n") ? brief : brief + "\n");
  const body = [`# step ${o.step}: exit ${out.code}`, "", out.stdout, out.stderr ? `\nstderr: ${out.stderr}` : ""].join("\n");
  writeFileSync(join(dir, "report.md"), body.trimEnd() + "\n");
}

function listSteps(root: string): WorkRunOutput {
  const base = join(root, ".orchestrate");
  if (!existsSync(base)) return { code: 0, stdout: "No steps recorded.", stderr: "" };
  const lines: string[] = [];
  for (const name of readdirSync(base).sort()) {
    const d = join(base, name);
    if (!statSync(d).isDirectory()) continue;
    const first = (f: string) => (existsSync(join(d, f)) ? readFileSync(join(d, f), "utf8").split("\n")[0].trim() : "");
    const report = first("report.md").replace(/^# step [^:]+: /, "") || "no report";
    const check = first("check.md") || "unchecked";
    lines.push(`${name} · ${existsSync(join(d, "brief.md")) ? "brief" : "no brief"} · ${report} · check: ${check}`);
  }
  return { code: 0, stdout: lines.length ? lines.join("\n") : "No steps recorded.", stderr: "" };
}

function writeCheck(root: string, step: string, verdict: string): WorkRunOutput {
  const line = verdict.split("\n")[0].trim();
  if (!/^(pass|fail: .+)$/.test(line)) {
    return { code: 2, stdout: "", stderr: 'work-run: verdict must start with "pass" or "fail: <why>"' };
  }
  const dir = join(root, ".orchestrate", step);
  if (!existsSync(dir)) return { code: 2, stdout: "", stderr: `work-run: no step "${step}" (run it with --step ${step} first)` };
  writeFileSync(join(dir, "check.md"), verdict.trim() + "\n");
  return { code: 0, stdout: `${step}: check ${line}`, stderr: "" };
}

/** Execute work-run CLI flow, returning exit code (0 ok, 1 failed, 2 usage, 3 cooling down, blocked, or unavailable) and output. */
export async function run(
  args: string[],
  brief: string,
  env: Record<string, string | undefined> = process.env,
): Promise<WorkRunOutput> {
  const out = await runInner(args, brief, env);
  const o = parseWorkArgs(args);
  if (!("error" in o) && o.step && brief && out.code !== 2) {
    try {
      saveStep(o, brief, out);
    } catch (e) {
      return { ...out, stderr: [out.stderr, `work-run: could not save step files: ${(e as Error).message}`].filter(Boolean).join("\n") };
    }
  }
  return out;
}

async function runInner(
  args: string[],
  brief: string,
  env: Record<string, string | undefined>,
): Promise<WorkRunOutput> {
  return withEnv(env, async () => {
    const usage = (m: string): WorkRunOutput => ({ code: 2, stdout: "", stderr: `work-run: ${m}` });
    const o = parseWorkArgs(args);
    if ("error" in o) return usage(o.error);

    if (o.detect) return runDetect(o);
    if (o.suggest !== undefined) return runSuggest(o);
    if (o.runs !== undefined) return runListRuns(o.runs);
    if (o.probe !== undefined) return runProbe(o);

    if (o.steps || o.check !== undefined) {
      const top = git(o.dir ?? process.cwd(), "rev-parse", "--show-toplevel").stdout.trim();
      if (!top) return usage("not inside a git repo");
      if (o.steps) return listSteps(top);
      if (!brief) return usage("--check needs the verdict on stdin");
      return writeCheck(top, o.check!, brief);
    }

    if (!brief) return usage("empty brief on stdin");

    const root = git(o.dir ?? process.cwd(), "rev-parse", "--show-toplevel").stdout.trim();
    if (!root) return usage("not inside a git repo");

    if (!o.provider) {
      try {
        o.provider = defaultProvider(root);
      } catch (e) {
        return usage((e as Error).message);
      }
      if (!o.fallback.length) o.fallback = defaultFallback(o.provider, root);
    }

    let cwd = root;
    if (o.worktree) {
      const wt = ensureWorktree(root, o.worktree, "work");
      if ("error" in wt) return usage(wt.error);
      cwd = wt.cwd;
    }

    let reviewDiff: string | null = null;
    if (o.mode === "review") {
      const diffRes = readReviewDiff(cwd, o);
      if ("error" in diffRes) return usage(diffRes.error);
      reviewDiff = diffRes.diff;
    }

    const testAllow = o.mode === "code" && o.test ? allowFromTest(o.test) : null;
    const warnLines = (testAllow?.rejected ?? []).map((r) =>
      r.reason ? `WARN rejected test command: ${r.prefix} (${r.reason})` : `WARN rejected test command: ${r.prefix}`,
    );

    const chain = [...new Set([o.provider, ...o.fallback])];
    const runs = readRuns();
    const before = o.mode === "code" ? snapshot(cwd) : new Map<string, FileState>();
    const attempts: AttemptInfo[] = [];

    let lastRes: RunResult | null = null;
    let lastAfter: Map<string, FileState> = before;
    let lastChanged: string[] = [];
    let lastSkipped: SkippedProvider | null = null;

    for (let i = 0; i < chain.length; i++) {
      const providerName = chain[i];
      const now = new Date();
      const health = o.force ? null : healthOf(providerName, runs, now);
      if (health && (health.state === "cooling" || health.state === "blocked")) {
        lastSkipped = {
          provider: providerName,
          state: health.state,
          ...(health.until ? { until: health.until } : {}),
          ...(health.reason ? { reason: health.reason } : {}),
        };
        attempts.push({
          provider: providerName,
          status: health.state === "cooling" ? "cooling_down" : "blocked",
        });
        if (i < chain.length - 1) continue;
        break;
      }

      lastSkipped = null;
      const provider: Provider = getProvider(providerName);
      const allow =
        o.mode === "code" && provider.capabilities.shell
          ? testAllow
            ? testAllow.allowed
            : []
          : undefined;
      const prompt = buildPrompt(o, provider.capabilities.shell, brief, reviewDiff, allow);
      const isFirstContinue = i === 0 && Boolean(o.continue);

      const res = await provider.run({
        prompt,
        mode: o.mode,
        cwd,
        model: i === 0 ? o.model : undefined,
        effort: o.effort,
        timeoutS: o.timeout,
        resume: isFirstContinue ? o.continue : undefined,
        ...(allow !== undefined ? { allow } : {}),
      });

      const after = o.mode === "code" ? snapshot(cwd) : new Map<string, FileState>();
      const changed = o.mode === "code" ? changedBetween(before, after) : [];
      const note = res.error || (res.status !== "ok" ? `${res.provider} ${res.status}` : undefined);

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
        fixups: isFirstContinue ? 1 : 0,
        repo: root,
        ...(note ? { note } : {}),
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
        if (o.worktree) lines.push(`WORKTREE: .worktrees/${o.worktree} (branch ${worktreeBranch(cwd, `work/${o.worktree}`)})`);
        if (o.mode === "code") lines.push(changedReport(cwd, changed, after));
        if (attempts.length > 1) {
          lines.push(`FALLBACK: ${attempts.map((a) => `${a.provider} (${a.status})`).join(" -> ")}`);
        }
        lines.push(...warnLines, "");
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

    if (!lastRes && lastSkipped) {
      const statusLabel = lastSkipped.state === "cooling" ? "cooling_down" : "blocked";
      const lines = [
        workStatusLine(statusLabel, o.mode, lastSkipped.provider, o.model ?? "default", 0),
        ...(attempts.length > 1
          ? [`FALLBACK: ${attempts.map((a) => `${a.provider} (${a.status})`).join(" -> ")}`]
          : []),
        ...warnLines,
        "",
        formatSkipMessage(lastSkipped),
      ];
      return { code: 3, stdout: lines.join("\n"), stderr: "" };
    }

    if (lastSkipped && lastRes && FALLBACK_STATUSES.has(lastRes.status)) {
      const lines = [
        workStatusLine(lastRes.status, o.mode, lastRes.provider, lastRes.model, Math.round(lastRes.durationS), lastRes.tokens),
      ];
      if (attempts.length > 1) {
        lines.push(`FALLBACK: ${attempts.map((a) => `${a.provider} (${a.status})`).join(" -> ")}`);
      }
      lines.push(...warnLines, "", formatSkipMessage(lastSkipped));
      return { code: 3, stdout: lines.join("\n"), stderr: "" };
    }

    const res = lastRes!;
    const lines = [
      workStatusLine(res.status, o.mode, res.provider, res.model, Math.round(res.durationS), res.tokens),
    ];
    if (res.conversationId) lines.push(workConversationLine(res.conversationId, res.provider, o.worktree));
    if (o.worktree) lines.push(`WORKTREE: .worktrees/${o.worktree} (branch ${worktreeBranch(cwd, `work/${o.worktree}`)})`);
    if (o.mode === "code" && lastChanged.length > 0) lines.push(changedReport(cwd, lastChanged, lastAfter));
    if (attempts.length > 1) {
      lines.push(`FALLBACK: ${attempts.map((a) => `${a.provider} (${a.status})`).join(" -> ")}`);
    }
    lines.push(...warnLines, "", res.error || `${res.provider} ${res.status}`);
    const exitCode = res.status === "unavailable" ? 3 : 1;
    return { code: exitCode, stdout: lines.join("\n"), stderr: "" };
  });
}
