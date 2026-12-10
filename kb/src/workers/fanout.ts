/**
 * Fan-out engine: split many files into chunks, extract each chunk in parallel through
 * worker providers, validate coverage, cache per file, merge. Generalized from Graphify's
 * parallel subagent extraction.
 *
 * Rules: chunks hold at most maxFiles files and maxLines lines; a file over soloOver lines gets
 * its own chunk; same-directory files are grouped. Each chunk must return JSON
 * `{coverage: {path: linesRead}, items: [{sourceFile, ...}]}`. A failed chunk (bad status,
 * invalid JSON, no coverage) is retried once on the next provider of the chain. If more than half
 * of the chunks still fail the run is aborted and returns no items (callers write nothing).
 * Coverage 0/missing drops the file's items (unread); partial keeps them but is never cached as
 * complete. Cache key: sha1(content) + spec.version, one entry per file.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kbHome } from "../store.ts";
import { getProvider } from "./providers/index.ts";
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
  /** JSON schema: object with `coverage` (object) and `items` (array, each with sourceFile). */
  schema: object;
}

/** Base schema helper: wraps an item schema with the required coverage map. */
export function fanoutSchema(itemProps: Record<string, unknown> = {}, extraRequired: string[] = []): object {
  return {
    type: "object",
    required: ["coverage", "items"],
    properties: {
      coverage: { type: "object", additionalProperties: { type: "number" } },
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

export type FileStatus = "ok" | "partial" | "unread" | "cached";

export interface FanoutResult {
  items: FanoutItem[];
  perFile: Array<{ path: string; status: FileStatus }>;
  chunks: { n: number; ok: number; failed: number; retried: number };
  tokens: { input: number; output: number };
  aborted?: string;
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
  coverage: Record<string, number>;
  items: FanoutItem[];
}

function validate(data: unknown): Validated | null {
  if (!data || typeof data !== "object") return null;
  const d = data as { coverage?: unknown; items?: unknown };
  if (!d.coverage || typeof d.coverage !== "object" || Array.isArray(d.coverage)) return null;
  if (!Array.isArray(d.items)) return null;
  const items = d.items.filter(
    (i): i is FanoutItem => !!i && typeof i === "object" && typeof (i as FanoutItem).sourceFile === "string",
  );
  return { coverage: d.coverage as Record<string, number>, items };
}

export async function runFanout(opts: FanoutOpts): Promise<FanoutResult> {
  const { spec, root, chain } = opts;
  if (chain.length === 0) throw new Error("fanout: empty provider chain");
  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const cacheDir = opts.cacheDir ?? join(kbHome(), "cache", "fanout", spec.id);
  const runId = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const runDir = join(kbHome(), "tmp", "fanout", runId);
  const concurrency = opts.concurrency ?? 3;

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
    const prompt = spec.prompt(files);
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
        v = validate(res.data);
        if (!v) {
          st = "invalid";
          error = "invalid JSON or missing coverage/items";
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
      const n = Number(v.coverage[f.path]);
      if (!Number.isFinite(n) || n <= 0) {
        status.set(f.path, "unread");
        continue;
      }
      const items = v.items.filter((it) => it.sourceFile === f.path);
      itemsByFile.set(f.path, items);
      if (n < f.lines) {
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
  if (existsSync(runDir)) rmSync(runDir, { recursive: true, force: true });
  return {
    items,
    perFile: paths.map((path) => ({ path, status: status.get(path) ?? "unread" })),
    chunks: stats,
    tokens,
  };
}
