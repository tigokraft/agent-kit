// Operations behind the kb CLI that talk to agy or git: bootstrap, refresh, map, extract, sync.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { DEFAULT_MODEL } from "./agy.ts";
import { codeIndexFor } from "./code/index.ts";
import { DATA_NOTE, fileSummarySpec } from "./specs/file-summary.ts";
import { GITATTRIBUTES, GITIGNORE, KbStore, TYPES, kbHome, openKb, type EntryType, type Scope } from "./store.ts";
import { resolveChain } from "./workers/config.ts";
import { runFanout } from "./workers/fanout.ts";
import { getProvider } from "./workers/providers/index.ts";
import { appendRun } from "./workers/runs.ts";
import type { Effort, RunResult } from "./workers/types.ts";

export { DATA_NOTE };

export function log(msg: string): void {
  const t = new Date();
  const hms = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  console.error(`[kb ${hms}] ${msg}`);
}

const git = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8", maxBuffer: 1 << 26 });

// ---- file selection -------------------------------------------------------------------------

const SKIP_NAMES = new Set(["package-lock.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock", "go.sum", "poetry.lock"]);
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".pdf", ".zip", ".gz", ".tar", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".mp3", ".mp4", ".mov", ".wasm", ".bin", ".so", ".dylib", ".a", ".o", ".db", ".sqlite", ".onnx", ".class", ".jar",
]);
export const MAX_FILE_BYTES = 200_000;

/** Text files worth summarizing: tracked + untracked-not-ignored, minus .kb, lockfiles, binaries and huge files. */
export function listSourceFiles(root: string): string[] {
  const r = git(root, "ls-files", "-co", "--exclude-standard", "-z");
  if (r.status !== 0) return [];
  return r.stdout
    .split("\0")
    .filter(Boolean)
    .filter((p) => !p.startsWith(".kb/") && !SKIP_NAMES.has(basename(p)) && !BINARY_EXT.has(extname(p).toLowerCase()))
    .filter((p) => {
      try {
        const st = statSync(join(root, p));
        if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) return false;
        return !readFileSync(join(root, p)).subarray(0, 4096).includes(0);
      } catch {
        return false;
      }
    })
    .sort();
}

// ---- bootstrap / refresh --------------------------------------------------------------------

export interface BootstrapOptions {
  repo?: string;
  force?: boolean;
  /** Model for the first provider of the chain (default for agy: KB_AGY_MODEL or the agy default). */
  model?: string;
  effort?: Effort;
  /** Provider chain, first is primary, the second is the retry provider (default: worker config, else the first installed CLI). */
  providers?: string[];
  concurrency?: number;
  /** Only new or stale files (kb refresh). */
  refresh?: boolean;
}

/** "a,b" -> ["a","b"]; empty/undefined -> [] (callers then use resolveChain: worker config, else the first installed CLI). */
export function parseProviders(v: string | undefined): string[] {
  return (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

function modelsFor(chain: string[], model?: string): Record<string, string> {
  const m: Record<string, string> = {};
  if (chain.includes("agy")) m.agy = DEFAULT_MODEL;
  if (model) m[chain[0]] = model;
  return m;
}

/**
 * Files that need a summary. all (bootstrap --force): every file; new (bootstrap): files without a file entry;
 * stale (refresh): new files plus files whose covering entry is stale for that path.
 */
export function filesToSummarize(store: KbStore, files: string[], mode: "all" | "new" | "stale"): string[] {
  if (mode === "all") return files;
  const entries = store.load().filter((e) => e.type === "file");
  return files.filter((p) => {
    const covering = entries.filter((e) => e.paths?.includes(p));
    if (!covering.length) return true;
    if (mode !== "stale") return false;
    return covering.every((e) => store.staleOf(e).some((s) => s.path === p)) || covering.some(isPartialSummary);
  });
}

/** A file entry written from a partial read by the summarizer (human-edited entries never match). */
export function isPartialSummary(e: { source?: string; confidence?: string }): boolean {
  return e.source === "agy-summary" && e.confidence === "ambiguous";
}

/** Remove file entries whose files are all gone. */
export function removeGoneFileEntries(store: KbStore): string[] {
  const gone = store
    .load()
    .filter((e) => e.type === "file" && e.paths?.length && e.paths.every((p) => !existsSync(join(store.root!, p))))
    .map((e) => e.id);
  if (gone.length) store.delete(gone);
  for (const id of gone) log(`removed ${id} (file gone)`);
  return gone;
}

export interface BootstrapResult {
  summarized: number;
  partial: number;
  /** Files that got no entry (unread, or everything when aborted). */
  unread: string[];
  cached: number;
  tokens: number;
  aborted?: string;
  runDir?: string;
}

export async function bootstrap(opts: BootstrapOptions = {}): Promise<BootstrapResult> {
  const kb = openKb(opts.repo);
  const store = kb.repo;
  if (!store?.root) throw new Error("not inside a repo (use --repo <path>)");
  const chain = resolveChain(opts.providers, store.root);
  const root = store.root;
  let removed: string[] = [];
  if (opts.refresh) {
    removed = removeGoneFileEntries(store);
    // Always refresh the code index first. TODO: code-only fast path (skip summarizing code files the index covers).
    await codeIndexFor(store);
  }
  const files = listSourceFiles(root);
  const todo = filesToSummarize(store, files, opts.force ? "all" : opts.refresh ? "stale" : "new");
  const partialRetries = (() => {
    if (!opts.refresh || opts.force) return 0;
    const fileEntries = store.load().filter((e) => e.type === "file");
    return todo.filter((p) => fileEntries.some((e) => e.paths?.includes(p) && isPartialSummary(e))).length;
  })();
  log(`${store.name}: ${files.length} files, ${todo.length} to summarize${partialRetries ? ` (${partialRetries} partial ${partialRetries === 1 ? "retry" : "retries"})` : ""} with ${chain.join(",")}`);
  const res = await runFanout({
    spec: fileSummarySpec,
    files: todo,
    root,
    chain,
    concurrency: opts.concurrency,
    cacheDir: join(kbHome(), "cache", "fanout", fileSummarySpec.id),
    models: modelsFor(chain, opts.model),
    efforts: opts.effort ? { [chain[0]]: opts.effort } : undefined,
    onAttempt: (a) =>
      log(`chunk ${a.chunk} attempt ${a.attempt} ${a.provider}: ${a.status} (${a.files.length} files)${a.error ? `: ${a.error.slice(0, 200)}` : ""}`),
  });
  const tokens = res.tokens.input + res.tokens.output;
  if (res.aborted) {
    log(`aborted: ${res.aborted}`);
    return { summarized: 0, partial: 0, unread: todo, cached: 0, tokens, aborted: res.aborted, runDir: res.runDir };
  }
  const state = new Map(res.perFile.map((f) => [f.path, f.status]));
  const written = new Set<string>();
  const todoSet = new Set(todo);
  let summarized = 0;
  let partial = 0;
  for (const it of res.items) {
    const path = it.sourceFile;
    if (written.has(path) || state.get(path) === "unread" || !todoSet.has(path)) continue;
    if (typeof it.title !== "string" || typeof it.body !== "string" || !it.title.trim() || !it.body.trim()) continue;
    const isPartial = state.get(path) === "partial";
    const title = it.title.startsWith(path) ? it.title : `${path} \u2014 ${it.title}`;
    const body = it.body
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((b) => `- ${b.replace(/^[-*]\s+/, "")}`)
      .join("\n");
    store.put({
      type: "file",
      title,
      body,
      paths: [path],
      author: "agy-bootstrap",
      source: "agy-summary",
      confidence: isPartial ? "ambiguous" : "inferred",
    });
    written.add(path);
    if (isPartial) partial++;
    else summarized++;
  }
  const unread = todo.filter((p) => !written.has(p));
  const cached = res.perFile.filter((f) => f.status === "cached").length;
  const skipMap = !!opts.refresh && !opts.force && summarized + partial === 0 && removed.length === 0 && !!store.get(["map-repo"]).found.length;
  let mapTokens = 0;
  if (skipMap) log("map-repo unchanged");
  else mapTokens = await writeMap({ repo: opts.repo, model: opts.model, providers: chain });
  log(`done: ${summarized} summarized (${cached} cached), ${partial} partial, ${unread.length} unread, ~${tokens + mapTokens} tokens`);
  if (unread.length) log(`unread (no entry written): ${unread.join(", ")}`);
  if (res.runDir) log(`run dir kept: ${res.runDir}`);
  return { summarized, partial, unread, cached, tokens: tokens + mapTokens, runDir: res.runDir };
}

// ---- repo overview (type map, id map-repo) --------------------------------------------------

export const MANIFESTS = ["README.md", "readme.md", "package.json", "Cargo.toml", "pyproject.toml", "go.mod", "CLAUDE.md", "AGENTS.md"];

const MAP_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" }, tags: { type: "array", items: { type: "string" } }, body: { type: "string" } },
  required: ["title", "tags", "body"],
};

/** The overview goes through the provider chain (--model applies to the first provider). */
export async function writeMap(opts: { repo?: string; model?: string; providers?: string[] } = {}): Promise<number> {
  const store = openKb(opts.repo).repo;
  if (!store?.root) throw new Error("not inside a repo (use --repo <path>)");
  const present = MANIFESTS.filter((m) => existsSync(join(store.root!, m)));
  const docs = present.map((m) => `### ${m}\n\`\`\`\n${readFileSync(join(store.root!, m), "utf8").slice(0, 6000)}\n\`\`\``);
  const dirs = new Map<string, number>();
  for (const f of listSourceFiles(store.root)) {
    const parts = f.split("/");
    const d = parts.length > 2 ? parts.slice(0, 2).join("/") : parts.length > 1 ? parts[0] : ".";
    dirs.set(d, (dirs.get(d) ?? 0) + 1);
  }
  const layout = [...dirs].map(([d, n]) => `${d}/ (${n} files)`).join("\n");
  const prompt = [
    `Write the overview entry of the knowledge base for the repo "${store.name}". Return JSON: title (one line: "<repo>: <what it is>"), tags (3-8 lowercase keywords), body.`,
    "Body is markdown with exactly these sections, terse bullets:",
    "## Purpose",
    "## Stack",
    "## Layout (one bullet per important directory: `dir/` -> role)",
    DATA_NOTE,
    "",
    ...docs,
    "",
    "### Directory listing",
    layout,
  ].join("\n");
  const chain = resolveChain(opts.providers, store.root);
  const workDir = join(kbHome(), "tmp", "map-work");
  mkdirSync(workDir, { recursive: true });
  let res: RunResult | undefined;
  for (const [i, name] of chain.entries()) {
    const model = (i === 0 ? opts.model : undefined) ?? (name === "agy" ? DEFAULT_MODEL : undefined);
    const r = await getProvider(name)
      .run({ prompt, mode: "extract", cwd: workDir, schema: MAP_SCHEMA, ...(model ? { model } : {}) })
      .catch(
        (e): RunResult => ({ status: "failed", provider: name, model: "", text: "", tokens: { input: 0, output: 0 }, durationS: 0, error: e instanceof Error ? e.message : String(e) }),
      );
    if (r.status === "ok") {
      res = r;
      break;
    }
    if (!FALLBACK_STATUSES.has(r.status) || i === chain.length - 1) {
      throw new Error(`map failed on ${name}: ${r.status}${r.error ? `: ${r.error.slice(0, 300)}` : ""}`);
    }
  }
  const data = res?.data as { title?: string; tags?: string[]; body?: string } | undefined;
  if (!res || !data || typeof data.title !== "string" || typeof data.body !== "string") {
    throw new Error(`map: ${res?.provider ?? chain[0]} returned no overview`);
  }
  store.put({ type: "map", id: "map-repo", title: data.title, tags: data.tags ?? [], paths: present, body: data.body, author: `${res.provider}-bootstrap` });
  log("map-repo written");
  return res.tokens.input + res.tokens.output;
}

// ---- extract lessons from a Claude Code transcript ------------------------------------------

export interface Turn {
  role: "user" | "assistant";
  text: string;
}

function blocksText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n");
}

/** Conversation turns with text (tool calls/results dropped) and the session cwd. */
export function readTranscript(path: string): { turns: Turn[]; userTurns: number; cwd?: string } {
  const turns: Turn[] = [];
  let cwd: string | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    cwd ??= o.cwd;
    if (o.isSidechain) continue;
    const role = o.message?.role ?? o.type;
    if (role !== "user" && role !== "assistant") continue;
    const text = blocksText(o.message?.content).trim();
    if (!text || (role === "user" && text.startsWith("<system-reminder>"))) continue;
    turns.push({ role, text });
  }
  return { turns, userTurns: turns.filter((t) => t.role === "user").length, cwd };
}

export function condense(turns: Turn[], maxChars = 80_000): string {
  const lines = turns.map((t) => `${t.role === "user" ? "USER" : "ASSISTANT"}: ${t.text.length > 1500 ? t.text.slice(0, 1500) + "…" : t.text}`);
  let text = lines.join("\n\n");
  if (text.length > maxChars) text = text.slice(0, maxChars / 2) + "\n\n[…]\n\n" + text.slice(-maxChars / 2);
  return text;
}

const EXTRACT_SCHEMA = {
  type: "object",
  properties: {
    entries: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["arch", "decision", "convention", "lesson", "gotcha"] },
          title: { type: "string" },
          body: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          paths: { type: "array", items: { type: "string" } },
          scope: { type: "string", enum: ["repo", "global"] },
        },
        required: ["type", "title", "body", "scope"],
      },
    },
  },
  required: ["entries"],
};

export function statePath(): string {
  return join(kbHome(), "state", "extracted.json");
}

function readExtracted(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(statePath(), "utf8"));
  } catch {
    return {};
  }
}

const FALLBACK_STATUSES = new Set(["quota", "unavailable", "auth"]);

export interface ExtractOptions {
  force?: boolean;
  model?: string;
  effort?: Effort;
  /** Provider chain: the next one is tried when a provider reports quota/unavailable/auth (default: worker config, else the first installed CLI). */
  providers?: string[];
}

export async function extract(transcript: string, opts: ExtractOptions = {}): Promise<number> {
  const name = basename(transcript);
  const { turns, userTurns, cwd } = readTranscript(transcript);
  if (userTurns < 2) {
    log(`skip ${name}: only ${userTurns} user turns`);
    return 0;
  }
  const done = readExtracted();
  if (!opts.force && done[transcript] === turns.length) {
    log(`skip ${name}: already extracted`);
    return 0;
  }
  const kb = openKb(cwd && existsSync(cwd) ? cwd : undefined);
  const known = [...(kb.repo?.load() ?? []), ...kb.global.load()].map((e) => `${e.id}: ${e.title}`).slice(0, 300);
  const prompt = [
    "Below is a coding-agent session transcript. Extract ONLY durable, non-obvious knowledge that would save a future agent time:",
    "decisions (what, why, rejected options), lessons (what failed, why, what works), gotchas/traps, conventions, architecture facts.",
    "Skip chit-chat, progress reports and anything obvious from reading the code. Prefer few high-value entries; return {\"entries\":[]} if nothing qualifies.",
    "Each entry: type, title (one line), body (terse bullets), tags, paths (repo-relative, optional), scope (repo-specific -> repo, cross-project -> global).",
    "If an entry matches an existing id below, reuse that id's topic instead of duplicating it.",
    "",
    "Existing entries:",
    ...known,
    "",
    "Transcript:",
    condense(turns),
  ].join("\n");
  const chain = resolveChain(opts.providers, kb.repo?.root ?? undefined);
  const workDir = join(kbHome(), "tmp", "extract-work");
  mkdirSync(workDir, { recursive: true });
  let res: RunResult | undefined;
  for (const [i, name] of chain.entries()) {
    const model = (i === 0 ? opts.model : undefined) ?? (name === "agy" ? DEFAULT_MODEL : undefined);
    const r = await getProvider(name)
      .run({
        prompt,
        mode: "extract",
        cwd: workDir,
        schema: EXTRACT_SCHEMA,
        ...(model ? { model } : {}),
        ...(i === 0 && opts.effort ? { effort: opts.effort } : {}),
      })
      .catch(
        (e): RunResult => ({ status: "failed", provider: name, model: "", text: "", tokens: { input: 0, output: 0 }, durationS: 0, error: e instanceof Error ? e.message : String(e) }),
      );
    appendRun({
      ts: new Date().toISOString(),
      kind: "extract",
      provider: r.provider || name,
      model: r.model,
      ...(i === 0 && opts.effort ? { effort: opts.effort } : {}),
      mode: "extract",
      status: r.status,
      durationS: r.durationS,
      tokensIn: r.tokens.input,
      tokensOut: r.tokens.output,
      changedFiles: 0,
      fixups: 0,
      ...(kb.repo ? { repo: kb.repo.name } : {}),
      ...(r.error ? { note: r.error.slice(0, 300) } : {}),
    });
    if (r.status === "ok") {
      res = r;
      break;
    }
    log(`extract via ${name}: ${r.status}${r.error ? ` (${r.error.replace(/\s*\n\s*/g, " ").slice(0, 200)})` : ""}`);
    if (!FALLBACK_STATUSES.has(r.status) || i === chain.length - 1) {
      throw new Error(`extract failed on ${name}: ${r.status}${r.error ? `: ${r.error.slice(0, 300)}` : ""}`);
    }
  }
  const data = res?.data as { entries?: { type: EntryType; title: string; body: string; tags?: string[]; paths?: string[]; scope: Scope }[] } | undefined;
  if (!res || !data || !Array.isArray(data.entries)) throw new Error(`extract: ${res?.provider ?? chain[0]} returned no entries array`);
  let savedGlobal = 0;
  for (const e of data.entries) {
    if (!TYPES.includes(e.type)) continue;
    const store = e.scope === "global" || !kb.repo ? kb.global : kb.repo;
    const saved = store.put({
      type: e.type,
      title: e.title,
      body: e.body,
      tags: e.tags,
      paths: e.paths,
      author: `${res.provider}-extract`,
      source: "extract",
      confidence: "inferred",
    });
    if (store.scope === "global") savedGlobal++;
    log(`saved [${store.scope}] ${saved.id}`);
  }
  mkdirSync(dirname(statePath()), { recursive: true });
  writeFileSync(statePath(), JSON.stringify({ ...done, [transcript]: turns.length }, null, 1));
  if (savedGlobal) sync();
  return data.entries.length;
}

// ---- global KB sync -------------------------------------------------------------------------

/** Commit everything in ~/.kb/global, pull --rebase and push (when a remote exists). */
export function sync(dir: string = kbHomeGlobal()): void {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, ".git"))) git(dir, "init", "-q", "-b", "main");
  if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), GITIGNORE);
  if (!existsSync(join(dir, ".gitattributes"))) writeFileSync(join(dir, ".gitattributes"), GITATTRIBUTES);
  git(dir, "add", "-A");
  if (git(dir, "diff", "--cached", "--quiet").status === 0) {
    log("nothing to commit");
  } else {
    const c = git(dir, "commit", "-q", "-m", `kb sync ${new Date().toISOString()}`);
    log(c.status === 0 ? "committed" : `commit: ${(c.stderr || c.stdout).trim()}`);
  }
  if (!git(dir, "remote").stdout.trim()) {
    log("no remote configured: skipping pull/push");
    return;
  }
  const hasUpstream = git(dir, "rev-parse", "--abbrev-ref", "@{u}").status === 0;
  if (hasUpstream) {
    const pull = git(dir, "pull", "--rebase", "-q");
    if (pull.status !== 0) log(`pull: ${(pull.stderr || pull.stdout).trim()}`);
  }
  const push = hasUpstream ? git(dir, "push", "-q") : git(dir, "push", "-q", "-u", "origin", "HEAD");
  log(push.status === 0 ? "pushed" : `push: ${(push.stderr || push.stdout).trim()}`);
}

function kbHomeGlobal(): string {
  return process.env.KB_GLOBAL_DIR || join(kbHome(), "global");
}
