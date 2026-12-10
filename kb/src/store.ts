// KB store: one JSON object per line in <kb dir>/kb.jsonl (source of truth, git-friendly),
// plus a disposable bun:sqlite FTS5 index (index.db) rebuilt whenever kb.jsonl changes.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

export const TYPES = ["map", "file", "arch", "decision", "convention", "lesson", "gotcha", "note", "todo"] as const;
export type EntryType = (typeof TYPES)[number];
export type Scope = "repo" | "global";
export const SOURCES = ["agy-summary", "docs-pass", "human", "orchestrator", "comment", "extract"] as const;
export type EntrySource = (typeof SOURCES)[number];
export const CONFIDENCES = ["extracted", "inferred", "ambiguous"] as const;
export type EntryConfidence = (typeof CONFIDENCES)[number];

/** Throws a clear error for unknown provenance values (undefined is fine). */
export function validateProvenance(p: { source?: unknown; confidence?: unknown; verified?: unknown }): void {
  if (p.source !== undefined && !(SOURCES as readonly unknown[]).includes(p.source))
    throw new Error(`invalid source ${JSON.stringify(p.source)} (expected one of: ${SOURCES.join(", ")})`);
  if (p.confidence !== undefined && !(CONFIDENCES as readonly unknown[]).includes(p.confidence))
    throw new Error(`invalid confidence ${JSON.stringify(p.confidence)} (expected one of: ${CONFIDENCES.join(", ")})`);
  if (p.verified !== undefined) {
    const v = p.verified;
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v) || Number.isNaN(Date.parse(v)))
      throw new Error(`invalid verified ${JSON.stringify(v)} (expected an ISO date, e.g. 2026-01-31)`);
  }
}

export interface Entry {
  id: string;
  type: EntryType;
  title: string;
  tags?: string[];
  paths?: string[];
  hashes?: Record<string, string>;
  author: string;
  updated: string;
  body: string;
  source?: EntrySource;
  confidence?: EntryConfidence;
  verified?: string;
}

export interface PutInput {
  type: EntryType;
  title: string;
  body: string;
  tags?: string[];
  paths?: string[];
  id?: string;
  author?: string;
  source?: EntrySource;
  confidence?: EntryConfidence;
  verified?: string;
}

export interface StaleProblem {
  path: string;
  state: "changed" | "missing";
}

export interface SearchOptions {
  query?: string;
  type?: EntryType;
  tags?: string[];
  path?: string;
  limit?: number;
}

export interface SearchHit {
  entry: Entry;
  snippet: string;
}

export const GITIGNORE = "index.db*\n.lock\n";
export const GITATTRIBUTES = "kb.jsonl merge=union\n";

/** ~/.kb (override with KB_HOME): global KB, state, logs. */
export function kbHome(): string {
  return process.env.KB_HOME || join(homedir(), ".kb");
}

export function globalDir(): string {
  return process.env.KB_GLOBAL_DIR || join(kbHome(), "global");
}

/**
 * Repo root for a path inside a repo: git toplevel, else the nearest ancestor that has a .kb directory.
 * The KB home (~/.kb) is never a repo KB, so its parent (usually ~) is skipped.
 */
export function resolveRepoRoot(start: string = process.cwd()): string | null {
  let dir = resolve(start);
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  const home = resolve(kbHome());
  for (let d = dir; ; d = dirname(d)) {
    const kb = join(d, ".kb");
    if (existsSync(kb) && resolve(kb) !== home) return d;
    if (dirname(d) === d) return null;
  }
}

export function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Default id: <type>-<slug(title)> (60 chars of slug), or file-<slug(path)> (90 chars) for a single-path file entry. */
export function defaultId(type: string, title: string, paths?: string[]): string {
  if (type === "file" && paths?.length === 1) return `file-${slug(paths[0]).slice(0, 90).replace(/-+$/, "")}`;
  return `${type}-${slug(title).slice(0, 60).replace(/-+$/, "")}`;
}

/** Canonical line: fixed key order, empty tags/paths/hashes omitted, compact separators. */
export function serialize(e: Entry): string {
  const o: Record<string, unknown> = { id: e.id, type: e.type, title: e.title };
  if (e.tags?.length) o.tags = e.tags;
  if (e.paths?.length) o.paths = e.paths;
  if (e.hashes && Object.keys(e.hashes).length) o.hashes = e.hashes;
  o.author = e.author;
  o.updated = e.updated;
  o.body = e.body;
  if (e.source) o.source = e.source;
  if (e.confidence) o.confidence = e.confidence;
  if (e.verified) o.verified = e.verified;
  return JSON.stringify(o);
}

/** First 10 hex chars of the sha1 of the file content; null for anything that is not a readable file. */
export function hashFile(abs: string): string | null {
  try {
    if (!statSync(abs).isFile()) return null;
    return createHash("sha1").update(readFileSync(abs)).digest("hex").slice(0, 10);
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class KbStore {
  private db: Database | null = null;
  constructor(
    readonly dir: string,
    readonly root: string | null,
    readonly scope: Scope,
  ) {}

  get file(): string {
    return join(this.dir, "kb.jsonl");
  }
  get indexFile(): string {
    return join(this.dir, "index.db");
  }
  get name(): string {
    return this.scope === "global" ? "global" : (this.root ? this.root.split("/").filter(Boolean).pop()! : "repo");
  }

  /** Entries in file order (sorted by id on write). */
  load(): Entry[] {
    if (!existsSync(this.file)) return [];
    const out: Entry[] = [];
    const lines = readFileSync(this.file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      try {
        out.push(JSON.parse(line) as Entry);
      } catch (e) {
        throw new Error(`${this.file}:${i + 1}: invalid JSON line (${(e as Error).message})`);
      }
    });
    return out;
  }

  private ensureFiles(): void {
    mkdirSync(this.dir, { recursive: true });
    const ig = join(this.dir, ".gitignore");
    if (!existsSync(ig)) writeFileSync(ig, GITIGNORE);
    const ga = join(this.dir, ".gitattributes");
    if (!existsSync(ga)) writeFileSync(ga, GITATTRIBUTES);
  }

  private withLock<T>(fn: () => T): T {
    this.ensureFiles();
    const lock = join(this.dir, ".lock");
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        closeSync(openSync(lock, "wx"));
        break;
      } catch {
        try {
          if (Date.now() - statSync(lock).mtimeMs > 30_000) unlinkSync(lock);
        } catch {}
        if (Date.now() > deadline) throw new Error(`kb: could not acquire ${lock}`);
        sleepSync(25);
      }
    }
    try {
      return fn();
    } finally {
      try {
        unlinkSync(lock);
      } catch {}
    }
  }

  /** Rewrite kb.jsonl (sorted by id) atomically. No-op when the bytes would not change. */
  private save(entries: Entry[]): void {
    const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const text = sorted.length ? sorted.map(serialize).join("\n") + "\n" : "";
    if (existsSync(this.file) && readFileSync(this.file, "utf8") === text) return;
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, this.file);
  }

  private normalizePath(p: string): string {
    let q = p.trim();
    if (this.root && isAbsolute(q)) {
      const rel = relative(this.root, q);
      if (!rel.startsWith("..")) q = rel;
    }
    return q.replace(/^\.\//, "").replace(/\/+$/, "");
  }

  put(input: PutInput, now: Date = new Date()): Entry {
    validateProvenance(input);
    return this.withLock(() => {
      const entries = this.load();
      const paths = input.paths?.map((p) => this.normalizePath(p)).filter(Boolean);
      const id = input.id || defaultId(input.type, input.title, paths);
      const prev = entries.find((e) => e.id === id);
      const finalPaths = paths ?? prev?.paths;
      const hashes: Record<string, string> = {};
      if (this.root) {
        for (const p of finalPaths ?? []) {
          const h = hashFile(join(this.root, p));
          if (h) hashes[p] = h;
        }
      }
      // Provenance is kept when the update omits it. A machine rewrite (explicit non-human source) of
      // title/body without explicit confidence drops the old confidence and verified date; human/unset writes keep it.
      const human = !input.source || input.source === "human";
      const changed = !!prev && (prev.body !== input.body || prev.title !== input.title);
      const confidence = input.confidence ?? (changed && !human ? undefined : prev?.confidence);
      const entry: Entry = {
        id,
        type: input.type,
        title: input.title,
        tags: input.tags ?? prev?.tags,
        paths: finalPaths,
        hashes: Object.keys(hashes).length ? hashes : undefined,
        author: input.author || prev?.author || "claude",
        updated: now.toISOString(),
        body: input.body,
        source: input.source ?? prev?.source,
        confidence,
        verified: input.verified ?? (changed && !human ? undefined : prev?.verified),
      };
      this.save([...entries.filter((e) => e.id !== id), entry]);
      return entry;
    });
  }

  delete(ids: string[]): { deleted: string[]; missing: string[] } {
    return this.withLock(() => {
      const entries = this.load();
      const have = new Set(entries.map((e) => e.id));
      const deleted = ids.filter((i) => have.has(i));
      const missing = ids.filter((i) => !have.has(i));
      if (deleted.length) this.save(entries.filter((e) => !deleted.includes(e.id)));
      return { deleted, missing };
    });
  }

  get(ids: string[]): { found: Entry[]; missing: string[] } {
    const all = this.load();
    const found: Entry[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const e = all.find((x) => x.id === id);
      if (e) found.push(e);
      else missing.push(id);
    }
    return { found, missing };
  }

  /** Paths whose file is gone or whose current content hash differs from the one recorded on write. */
  staleOf(e: Entry): StaleProblem[] {
    if (!this.root) return [];
    const out: StaleProblem[] = [];
    for (const p of e.paths ?? []) {
      const abs = join(this.root, p);
      if (!existsSync(abs)) {
        out.push({ path: p, state: "missing" });
        continue;
      }
      const recorded = e.hashes?.[p];
      if (!recorded) continue;
      const now = hashFile(abs);
      if (now !== null && now !== recorded) out.push({ path: p, state: "changed" });
    }
    return out;
  }

  stale(entries: Entry[] = this.load()): { entry: Entry; problems: StaleProblem[] }[] {
    return entries.map((entry) => ({ entry, problems: this.staleOf(entry) })).filter((x) => x.problems.length);
  }

  // ---- index -------------------------------------------------------------------------------

  private signature(): string {
    return existsSync(this.file) ? createHash("sha1").update(readFileSync(this.file)).digest("hex") : "empty";
  }

  /** Open the index, rebuilding it when kb.jsonl changed since the last build (or when forced). */
  index(force = false): Database {
    if (!this.db) {
      this.ensureFiles();
      this.db = new Database(this.indexFile);
      this.db.run("PRAGMA busy_timeout = 5000");
      try {
        this.db.run("PRAGMA journal_mode = WAL");
      } catch {}
      this.db.run("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
      this.db.run("CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, json TEXT)");
      this.db.run(
        "CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(id UNINDEXED, title, body, tags, paths, tokenize = 'porter unicode61')",
      );
    }
    const db = this.db;
    const sig = this.signature();
    const cur = db.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get("sig");
    if (force || cur?.v !== sig) {
      const entries = this.load();
      db.transaction(() => {
        db.run("DELETE FROM entries");
        db.run("DELETE FROM fts");
        const ie = db.prepare("INSERT OR REPLACE INTO entries (id, json) VALUES (?, ?)");
        const ins = db.prepare("INSERT INTO fts (id, title, body, tags, paths) VALUES (?, ?, ?, ?, ?)");
        for (const e of entries) {
          ie.run(e.id, JSON.stringify(e));
          ins.run(e.id, e.title, e.body, (e.tags ?? []).join(" "), (e.paths ?? []).join(" "));
        }
        db.run("INSERT OR REPLACE INTO meta (k, v) VALUES ('sig', ?)", [sig]);
      }).immediate();
    }
    return db;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  search(opts: SearchOptions = {}): SearchHit[] {
    const limit = opts.limit ?? 10;
    const tokens = (opts.query ?? "").match(/[\p{L}\p{N}]+/gu) ?? [];
    let hits: SearchHit[];
    if (tokens.length) {
      const db = this.index();
      const q = tokens.map((t) => `"${t}"`).join(" OR ");
      const rows = db
        .query<{ json: string; snip: string }, [string]>(
          `SELECT e.json AS json, snippet(fts, 2, '', '', '…', 28) AS snip
           FROM fts JOIN entries e ON e.id = fts.id
           WHERE fts MATCH ?1 ORDER BY bm25(fts, 0, 8, 1, 4, 3) LIMIT 1000`,
        )
        .all(q);
      hits = rows.map((r) => ({ entry: JSON.parse(r.json) as Entry, snippet: r.snip.replace(/\s+/g, " ").trim() }));
    } else {
      const all = this.load().sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0));
      hits = all.map((entry) => {
        const flat = entry.body.replace(/\s+/g, " ").trim();
        return { entry, snippet: flat.length > 160 ? flat.slice(0, 160) + "…" : flat };
      });
    }
    if (opts.type) hits = hits.filter((h) => h.entry.type === opts.type);
    if (opts.tags?.length) {
      const want = opts.tags.map((t) => t.toLowerCase());
      hits = hits.filter((h) => {
        const have = (h.entry.tags ?? []).map((t) => t.toLowerCase());
        return want.every((t) => have.includes(t));
      });
    }
    if (opts.path) {
      const q = this.normalizePath(opts.path);
      hits = hits.filter((h) =>
        (h.entry.paths ?? []).some((p) => p === q || p.startsWith(q + "/") || q.startsWith(p + "/")),
      );
    }
    return hits.slice(0, limit);
  }
}

export interface OpenedKb {
  repo: KbStore | null;
  global: KbStore;
}

/** Resolve the repo KB for `repoPath` (default cwd) and the global KB. */
export function openKb(repoPath?: string): OpenedKb {
  const root = resolveRepoRoot(repoPath ?? process.cwd());
  return {
    repo: root ? new KbStore(join(root, ".kb"), root, "repo") : null,
    global: new KbStore(globalDir(), null, "global"),
  };
}

/** Stores to consult for a scope filter (default all). */
export function storesFor(kb: OpenedKb, scope: "repo" | "global" | "all" = "all"): KbStore[] {
  const out: KbStore[] = [];
  if (scope !== "global" && kb.repo) out.push(kb.repo);
  if (scope !== "repo") out.push(kb.global);
  return out;
}

/** Store a put goes to: scope repo (default when inside a repo) or global. */
export function putStore(kb: OpenedKb, scope?: "repo" | "global"): KbStore {
  if (scope === "global") return kb.global;
  if (kb.repo) return kb.repo;
  if (scope === "repo") throw new Error("not inside a repo: pass repo=<absolute path inside the repo> or use scope global");
  return kb.global;
}
