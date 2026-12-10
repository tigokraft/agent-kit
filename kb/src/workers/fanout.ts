/**
 * Fan-out engine: split many files into chunks, extract each chunk in parallel through
 * worker providers, validate coverage, cache per file, merge. Generalized from Graphify's
 * parallel subagent extraction.
 *
 * Rules: chunks hold at most maxFiles files and maxLines lines; a file over soloOver lines gets
 * its own chunk; same-directory files are grouped. Each chunk must return JSON
 * `{coverage: {path: linesRead}, items: [{sourceFile, ...}]}` (or array-shaped `coverage: [{path, lines}]`;
 * keys and values are normalized). A failed chunk (bad status, invalid JSON, or items for a file with
 * no coverage entry) is retried once on the next provider of the chain; if a retry still has items
 * without coverage, those files become partial. If more than half of the chunks still fail the run is
 * aborted and returns no items (callers write nothing). Coverage 0/missing (without items) drops the
 * file's items (unread); partial keeps them but is never cached as complete. Run dir is kept when any
 * file is unread/partial or any chunk fails. Cache key: sha1(content) + spec.version, one entry per file.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { kbHome } from "../store.ts";
import { getProvider } from "./providers/index.ts";
import { findBalancedBraceSpans } from "./providers/shared.ts";
import type { Effort, RunResult } from "./types.ts";

export interface FanoutFile {
  path: string;
  lines: number;
}

export interface ChunkOpts {
  maxFiles: number;
  maxLines: number;
  soloOver: number;
}

export const DEFAULT_CHUNK_OPTS: ChunkOpts = { maxFiles: 22, maxLines: 6000, soloOver: 2000 };

/** Pure, deterministic: sort by (dir, path), solo for huge files, greedy fill respecting limits. */
export function planChunks(files: FanoutFile[], opts: Partial<ChunkOpts> = {}): FanoutFile[][] {
  const o = { ...DEFAULT_CHUNK_OPTS, ...opts };
  const sorted = [...files].sort((a, b) => {
    const da = dirname(a.path);
    const db = dirname(b.path);
    if (da !== db) return da < db ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const chunks: FanoutFile[][] = [];
  let cur: FanoutFile[] = [];
  let curLines = 0;
  const flush = () => {
    if (cur.length) chunks.push(cur);
    cur = [];
    curLines = 0;
  };
  for (const f of sorted) {
    if (f.lines > o.soloOver) {
      flush();
      chunks.push([f]);
      continue;
    }
    if (cur.length >= o.maxFiles || curLines + f.lines > o.maxLines) flush();
    cur.push(f);
    curLines += f.lines;
  }
  flush();
  return chunks;
}

export interface ChunkFile extends FanoutFile {
  content: string;
}

export interface FanoutItem {
  sourceFile: string;
  [k: string]: unknown;
}

export interface Spec {
  id: string;
  /** Bump when the prompt/schema changes: invalidates the cache. */
  version: string;
  prompt(files: ChunkFile[]): string;
  /** JSON schema: object with `coverage` (array of {path, lines}) and `items` (array, each with sourceFile). */
  schema: object;
}

/** Base schema helper: wraps an item schema with the required coverage map. */
export function fanoutSchema(itemProps: Record<string, unknown> = {}, extraRequired: string[] = []): object {
  return {
    type: "object",
    required: ["coverage", "items"],
    properties: {
      coverage: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "lines"],
          properties: { path: { type: "string" }, lines: { type: "integer" } },
        },
      },
      items: {
        type: "array",
        items: {
          type: "object",
          required: ["sourceFile", ...extraRequired],
          properties: { sourceFile: { type: "string" }, ...itemProps },
        },
      },
    },
  };
}

export interface AttemptInfo {
  chunk: number;
  attempt: number;
  provider: string;
  files: string[];
  status: RunResult["status"] | "invalid";
  error?: string;
  tokens: { input: number; output: number };
  durationS: number;
}

export interface FanoutOpts {
  spec: Spec;
  /** Paths relative to root. */
  files: string[];
  root: string;
  /** Provider names; a chunk tries chain[0], then retries once on chain[1] (or the same if single). */
  chain: string[];
  /** Max parallel runs per provider (default 3). */
  concurrency?: number;
  /** Default KB_HOME/cache/fanout/SPECID. */
  cacheDir?: string;
  timeoutS?: number;
  onAttempt?: (a: AttemptInfo) => void;
  readFile?: (absPath: string) => string;
  models?: Record<string, string>;
  efforts?: Record<string, Effort>;
  chunkOpts?: Partial<ChunkOpts>;
  /** Hook: reconcile final items (e.g. deterministic facts win over semantic ones on id collision). */
  reconcile?: (items: FanoutItem[]) => FanoutItem[];
}

/** A non-empty file counts as fully read when the reported line count is > 0 and >= this share of its real line count... */
export const COVERAGE_TOLERANCE_RATIO = 0.95;
/** ...or, for files of at least COVERAGE_TOLERANCE_MIN_LINES lines, within this many lines of it (models miscount a few lines). */
export const COVERAGE_TOLERANCE_LINES = 5;
/** Minimum file size for the absolute line tolerance (small files must meet the ratio). */
export const COVERAGE_TOLERANCE_MIN_LINES = 40;

export function isFullyRead(reported: number, lines: number): boolean {
  if (lines <= 0) return true;
  if (!(reported > 0)) return false;
  if (reported >= Math.ceil(lines * COVERAGE_TOLERANCE_RATIO)) return true;
  return lines >= COVERAGE_TOLERANCE_MIN_LINES && reported >= lines - COVERAGE_TOLERANCE_LINES;
}

export type FileStatus = "ok" | "partial" | "unread" | "cached";

export interface FanoutResult {
  items: FanoutItem[];
  perFile: Array<{ path: string; status: FileStatus }>;
  chunks: { n: number; ok: number; failed: number; retried: number };
  tokens: { input: number; output: number };
  aborted?: string;
  runDir?: string;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const countLines = (s: string) => (s === "" ? 0 : s.endsWith("\n") ? s.split("\n").length - 1 : s.split("\n").length);

function cachePath(dir: string, path: string): string {
  return join(dir, `${sha1(path)}.json`);
}

function readCache(dir: string, path: string, hash: string, version: string): FanoutItem[] | null {
  try {
    const c = JSON.parse(readFileSync(cachePath(dir, path), "utf8"));
    if (c.sha1 === hash && c.version === version && c.complete === true && Array.isArray(c.items)) return c.items;
  } catch {}
  return null;
}

class Sem {
  private n = 0;
  private q: Array<() => void> = [];
  constructor(private max: number) {}
  async acquire(): Promise<void> {
    if (this.n < this.max) {
      this.n++;
      return;
    }
    await new Promise<void>((r) => this.q.push(r));
  }
  release(): void {
    const next = this.q.shift();
    if (next) next();
    else this.n--;
  }
}

interface Validated {
  coverage: Map<string, number>;
  items: FanoutItem[];
  missingCoverageFiles: string[];
}

function coverageContract(files: ChunkFile[]): string {
  const list = files.map((f) => `- ${f.path} (${f.lines} lines)`).join("\n");
  return [
    'Return "coverage" as an array with one entry {"path": <exactly one of these paths>, "lines": <number of lines you read>} per file. "lines" must be the line count from the file\'s header when you read the whole file, or the number of the last line you actually read otherwise; never an estimate:',
    list,
    'Every item in "items" must have "sourceFile" equal to one of these paths.',
  ].join("\n");
}

function makePathResolver(chunk: FanoutFile[], root: string): (raw: string) => string | null {
  const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const roots = normRoot ? [normRoot] : [];
  try {
    const rr = realpathSync(root).replace(/\\/g, "/").replace(/\/+$/, "");
    if (rr && rr !== normRoot) roots.push(rr);
  } catch {}

  const normalize = (raw: string): string => {
    let s = raw.trim().replace(/\\/g, "/");
    while (s.startsWith("./")) s = s.slice(2);
    for (const r of roots) {
      const prefix = `${r}/`;
      if (s.startsWith(prefix)) {
        s = s.slice(prefix.length);
        break;
      }
    }
    while (s.startsWith("./")) s = s.slice(2);
    return s;
  };

  const normToChunk = new Map<string, string>();
  const chunkEntries: Array<{ norm: string; raw: string }> = [];
  for (const f of chunk) {
    const norm = normalize(f.path);
    if (norm && !normToChunk.has(norm)) normToChunk.set(norm, f.path);
    chunkEntries.push({ norm, raw: f.path });
  }

  return (raw: string): string | null => {
    const s = normalize(raw);
    if (!s) return null;
    const exact = normToChunk.get(s);
    if (exact) return exact;

    const base = posix.basename(s);
    if (base) {
      const byBase = chunkEntries.filter((e) => posix.basename(e.norm) === base);
      if (byBase.length === 1) return byBase[0].raw;
    }

    const rel = s.replace(/^\/+/, "");
    if (rel) {
      const bySuffix = chunkEntries.filter((e) => e.norm === rel || e.norm.endsWith(`/${rel}`));
      if (bySuffix.length === 1) return bySuffix[0].raw;
      const byRevSuffix = chunkEntries.filter((e) => rel.endsWith(`/${e.norm}`));
      if (byRevSuffix.length === 1) return byRevSuffix[0].raw;
    }
    return null;
  };
}

function coerceCoverageValue(val: unknown, fullLines: number): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "boolean") return val ? fullLines : 0;
  if (typeof val === "string") {
    const t = val.trim().toLowerCase();
    if (!t) return null;
    if (t === "full" || t === "all") return fullLines;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function validate(data: unknown, chunk: FanoutFile[], root: string): Validated | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as { coverage?: unknown; items?: unknown };
  if (!d.coverage || typeof d.coverage !== "object") return null;
  if (!Array.isArray(d.items)) return null;

  const rawEntries: Array<[string, unknown]> = [];
  if (Array.isArray(d.coverage)) {
    for (const entry of d.coverage) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const e = entry as { path?: unknown; lines?: unknown };
      if (typeof e.path === "string" && "lines" in e) rawEntries.push([e.path, e.lines]);
    }
    if (d.coverage.length > 0 && rawEntries.length === 0) return null;
  } else {
    rawEntries.push(...Object.entries(d.coverage));
  }

  const resolve = makePathResolver(chunk, root);
  const lineMap = new Map(chunk.map((f) => [f.path, f.lines]));
  const coverage = new Map<string, number>();
  for (const [rawKey, rawVal] of rawEntries) {
    const path = resolve(rawKey);
    if (!path) continue;
    const lines = lineMap.get(path);
    if (lines === undefined) continue;
    const n = coerceCoverageValue(rawVal, lines);
    if (n === null) continue;
    const prev = coverage.get(path);
    coverage.set(path, prev === undefined ? n : Math.max(prev, n));
  }

  if (chunk.length > 0 && coverage.size === 0) return null;

  const items: FanoutItem[] = [];
  const filesWithItems = new Set<string>();
  for (const rawItem of d.items) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    const candidate = rawItem as Partial<FanoutItem>;
    if (typeof candidate.sourceFile !== "string") continue;
    const item = candidate as FanoutItem;
    const resolved = resolve(item.sourceFile);
    if (resolved) {
      filesWithItems.add(resolved);
      items.push(resolved === item.sourceFile ? item : { ...item, sourceFile: resolved });
    } else {
      items.push(item);
    }
  }

  const missingCoverageFiles = chunk
    .filter((f) => {
      if (!filesWithItems.has(f.path)) return false;
      const n = coverage.get(f.path);
      return n === undefined || !Number.isFinite(n) || n <= 0;
    })
    .map((f) => f.path);

  return { coverage, items, missingCoverageFiles };
}

/** Validate structured data; if it fails or covers no chunk file, fall back to JSON objects found in the text. */
export function validateWithFallback(res: RunResult, chunk: FanoutFile[], root: string): Validated | null {
  const first = validate(res.data, chunk, root);
  if (first && first.coverage.size > 0) return first;
  let best: Validated | null = null;
  for (const span of findBalancedBraceSpans(res.text ?? "")) {
    let obj: unknown;
    try {
      obj = JSON.parse(span);
    } catch {
      continue;
    }
    const v = validate(obj, chunk, root);
    if (v && (!best || v.coverage.size > best.coverage.size)) best = v;
  }
  return best ?? first;
}

export async function runFanout(opts: FanoutOpts): Promise<FanoutResult> {
  const { spec, root, chain } = opts;
  if (chain.length === 0) throw new Error("fanout: empty provider chain");
  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const cacheDir = opts.cacheDir ?? join(kbHome(), "cache", "fanout", spec.id);
  const runId = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const runDir = join(kbHome(), "tmp", "fanout", runId);
  const concurrency =
    typeof opts.concurrency === "number" && Number.isFinite(opts.concurrency)
      ? Math.max(1, Math.floor(opts.concurrency))
      : 3;

  const status = new Map<string, FileStatus>();
  const itemsByFile = new Map<string, FanoutItem[]>();
  const hashes = new Map<string, string>();
  const contents = new Map<string, ChunkFile>();
  const paths = [...new Set(opts.files)];
  const todo: FanoutFile[] = [];

  for (const p of paths) {
    let content: string;
    try {
      content = read(join(root, p));
    } catch {
      status.set(p, "unread");
      continue;
    }
    const hash = sha1(content);
    const cached = readCache(cacheDir, p, hash, spec.version);
    if (cached) {
      status.set(p, "cached");
      itemsByFile.set(p, cached);
      continue;
    }
    const lines = countLines(content);
    if (lines === 0) {
      status.set(p, "ok");
      itemsByFile.set(p, []);
      continue;
    }
    hashes.set(p, hash);
    contents.set(p, { path: p, lines, content });
    todo.push({ path: p, lines });
  }

  const chunks = planChunks(todo, opts.chunkOpts);
  const stats = { n: chunks.length, ok: 0, failed: 0, retried: 0 };
  const tokens = { input: 0, output: 0 };
  const sems = new Map<string, Sem>();
  const sem = (name: string) => {
    let s = sems.get(name);
    if (!s) sems.set(name, (s = new Sem(concurrency)));
    return s;
  };
  if (chunks.length) mkdirSync(runDir, { recursive: true });

  const runChunk = async (idx: number, chunk: FanoutFile[]): Promise<Validated | null> => {
    const files = chunk.map((f) => contents.get(f.path) as ChunkFile);
    const basePrompt = spec.prompt(files).replace(/\n+$/, "");
    const prompt = basePrompt ? `${basePrompt}\n\n${coverageContract(files)}` : coverageContract(files);
    const names = files.map((f) => f.path);
    let retried = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const pname = chain[Math.min(attempt, chain.length - 1)];
      if (attempt === 1) retried = true;
      const s = sem(pname);
      await s.acquire();
      let res: RunResult;
      try {
        res = await getProvider(pname).run({
          prompt,
          mode: "extract",
          cwd: root,
          schema: spec.schema,
          ...(opts.timeoutS ? { timeoutS: opts.timeoutS } : {}),
          ...(opts.models?.[pname] ? { model: opts.models[pname] } : {}),
          ...(opts.efforts?.[pname] ? { effort: opts.efforts[pname] } : {}),
        });
      } catch (e) {
        res = {
          status: "failed",
          provider: pname,
          model: "",
          text: "",
          tokens: { input: 0, output: 0 },
          durationS: 0,
          error: e instanceof Error ? e.message : String(e),
        };
      } finally {
        s.release();
      }
      tokens.input += res.tokens.input;
      tokens.output += res.tokens.output;
      let v: Validated | null = null;
      let st: AttemptInfo["status"] = res.status;
      let error = res.error;
      if (res.status === "ok") {
        v = validateWithFallback(res, chunk, root);
        if (!v) {
          st = "invalid";
          error = "invalid JSON or missing coverage/items";
        } else if (attempt === 0 && v.missingCoverageFiles.length > 0) {
          st = "invalid";
          error = `items without coverage for: ${v.missingCoverageFiles.join(", ")}`;
          v = null;
        }
      }
      try {
        writeFileSync(
          join(runDir, `chunk_${String(idx + 1).padStart(2, "0")}${attempt ? `_retry${attempt}` : ""}.json`),
          JSON.stringify({ provider: pname, status: st, error, data: res.data ?? null, text: res.text }, null, 2),
        );
      } catch {}
      try {
        opts.onAttempt?.({
          chunk: idx + 1,
          attempt: attempt + 1,
          provider: pname,
          files: names,
          status: st,
          ...(error ? { error } : {}),
          tokens: res.tokens,
          durationS: res.durationS,
        });
      } catch {}
      if (v) {
        if (retried) stats.retried++;
        return v;
      }
    }
    stats.retried++;
    return null;
  };

  const results = await Promise.all(chunks.map((c, i) => runChunk(i, c)));
  for (const r of results) {
    if (r) stats.ok++;
    else stats.failed++;
  }

  if (stats.failed * 2 > stats.n) {
    return {
      items: [],
      perFile: paths.map((path) => ({ path, status: status.get(path) ?? "unread" })),
      chunks: stats,
      tokens,
      aborted: `${stats.failed}/${stats.n} chunks failed (run dir kept: ${runDir})`,
      ...(existsSync(runDir) ? { runDir } : {}),
    };
  }

  mkdirSync(cacheDir, { recursive: true });
  chunks.forEach((chunk, i) => {
    const v = results[i];
    if (!v) {
      for (const f of chunk) status.set(f.path, "unread");
      return;
    }
    for (const f of chunk) {
      const items = v.items.filter((it) => it.sourceFile === f.path);
      const n = v.coverage.get(f.path);
      if (n === undefined || !Number.isFinite(n) || n <= 0) {
        if (items.length > 0) {
          status.set(f.path, "partial");
          itemsByFile.set(f.path, items);
        } else {
          status.set(f.path, "unread");
        }
        continue;
      }
      itemsByFile.set(f.path, items);
      if (!isFullyRead(n, f.lines)) {
        status.set(f.path, "partial");
        continue;
      }
      status.set(f.path, "ok");
      writeFileSync(
        cachePath(cacheDir, f.path),
        JSON.stringify({ path: f.path, sha1: hashes.get(f.path), version: spec.version, complete: true, items }),
      );
    }
  });

  let items: FanoutItem[] = [];
  for (const p of paths) {
    if (status.get(p) !== "unread") items.push(...(itemsByFile.get(p) ?? []));
  }
  if (opts.reconcile) items = opts.reconcile(items);
  const perFile = paths.map((path) => ({ path, status: status.get(path) ?? "unread" }));
  const keepRunDir =
    (stats.failed > 0 || perFile.some((p) => p.status === "unread" || p.status === "partial")) &&
    existsSync(runDir);
  if (!keepRunDir && existsSync(runDir)) rmSync(runDir, { recursive: true, force: true });
  return {
    items,
    perFile,
    chunks: stats,
    tokens,
    ...(keepRunDir ? { runDir } : {}),
  };
}
