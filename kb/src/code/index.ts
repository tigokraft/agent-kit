import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { listSourceFiles } from "../ops.ts";
import type { KbStore } from "../store.ts";
import { extractFile } from "./extract.ts";
import { langOf } from "./parse.ts";
import type { CodeDef, FileExtract } from "./types.ts";

export type Confidence = "extracted" | "inferred" | "ambiguous";

export interface DefHit extends CodeDef {
  path: string;
}

export interface CallHit {
  path: string;
  line: number;
  callee: string;
  inDef: string | null;
  confidence: Confidence;
  score: number;
  level?: number;
}

export interface ImportHit {
  path: string;
  line: number;
  source: string;
  resolved: string | null;
}

export interface RefreshResult {
  parsed: number;
  removed: number;
  unchanged: number;
  aborted?: string;
  errors: string[];
}

export interface RefreshOptions {
  extract?: (path: string, src: string) => Promise<FileExtract | null>;
}

const RESOLVE_EXTS = [".ts", ".tsx", ".js", ".mjs", ".svelte", ".astro"] as const;
const RESOLVE_INDEX = ["index.ts", "index.js"] as const;

export const GENERATED_DIRS = new Set([
  "node_modules",
  ".svelte-kit",
  ".svelte-check",
  ".next",
  ".nuxt",
  ".astro",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "coverage",
  ".turbo",
  ".cache",
  "generated",
]);

function isGeneratedPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".min.js")) return true;
  return path.split("/").some((seg) => GENERATED_DIRS.has(seg));
}

/** Abort if >50% of indexed defs would vanish while <50% of indexed files were actually deleted from disk. */
export function shouldAbortShrink(before: number, after: number, deletedFiles: number, totalFiles: number): boolean {
  if (before <= 0 || totalFiles <= 0) return false;
  return before - after > before / 2 && deletedFiles < totalFiles / 2;
}

function isFile(abs: string): boolean {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

function normPath(p: string): string {
  return p.replace(/^\.\//, "");
}

function resolveImport(root: string, fromPath: string, source: string): string | null {
  if (!source.startsWith("./") && !source.startsWith("../") && source !== "." && source !== "..") {
    return null;
  }
  const dir = posix.dirname(fromPath);
  const joined = dir === "." ? source : `${dir}/${source}`;
  const base = posix.normalize(joined).replace(/\/+$/, "") || ".";
  if (base === ".." || base.startsWith("../")) return null;

  if (base !== "." && isFile(join(root, base))) return base;
  if (base !== ".") {
    for (const ext of RESOLVE_EXTS) {
      const candidate = `${base}${ext}`;
      if (isFile(join(root, candidate))) return candidate;
    }
  }
  for (const idx of RESOLVE_INDEX) {
    const candidate = base === "." ? idx : `${base}/${idx}`;
    if (isFile(join(root, candidate))) return candidate;
  }
  return null;
}

function sha1Short(buf: Buffer): string {
  return createHash("sha1").update(buf).digest("hex").slice(0, 10);
}

export function splitIdentifier(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 3 && t.length <= 30);
}

interface PendingFile {
  path: string;
  sha1: string;
  extract: FileExtract;
}

export class CodeIndex {
  constructor(
    readonly db: Database,
    readonly root: string,
  ) {
    this.db.run("CREATE TABLE IF NOT EXISTS code_files (path TEXT PRIMARY KEY, sha1 TEXT NOT NULL, lang TEXT NOT NULL)");
    this.db.run(
      "CREATE TABLE IF NOT EXISTS code_defs (path TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, parent TEXT, line INTEGER NOT NULL, end_line INTEGER NOT NULL, signature TEXT NOT NULL)",
    );
    this.db.run(
      "CREATE TABLE IF NOT EXISTS code_imports (path TEXT NOT NULL, line INTEGER NOT NULL, source TEXT NOT NULL, resolved TEXT)",
    );
    this.db.run(
      "CREATE TABLE IF NOT EXISTS code_calls (path TEXT NOT NULL, line INTEGER NOT NULL, callee TEXT NOT NULL, in_def TEXT)",
    );
    this.db.run("CREATE INDEX IF NOT EXISTS idx_code_defs_name ON code_defs(name)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_code_defs_path ON code_defs(path)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_code_calls_callee ON code_calls(callee)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_code_calls_path ON code_calls(path)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_code_imports_resolved ON code_imports(resolved)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_code_imports_path ON code_imports(path)");
  }

  async refresh(opts: RefreshOptions = {}): Promise<RefreshResult> {
    const extract = opts.extract ?? extractFile;
    const sourceFiles = listSourceFiles(this.root).filter((p) => !isGeneratedPath(p) && langOf(p) !== null);
    const currentSet = new Set(sourceFiles);

    const prevFiles = new Map<string, string>();
    for (const row of this.db.query<{ path: string; sha1: string }, []>("SELECT path, sha1 FROM code_files").all()) {
      prevFiles.set(row.path, row.sha1);
    }

    const gone: string[] = [];
    for (const p of prevFiles.keys()) {
      if (!currentSet.has(p)) gone.push(p);
    }
    const deletedFiles = gone.filter((p) => !existsSync(join(this.root, p))).length;

    let unchanged = 0;
    const toWrite: PendingFile[] = [];
    const errors: string[] = [];

    for (const path of sourceFiles) {
      let buf: Buffer;
      try {
        buf = readFileSync(join(this.root, path));
      } catch {
        errors.push(path);
        continue;
      }
      const sha1 = sha1Short(buf);
      if (prevFiles.get(path) === sha1) {
        unchanged++;
        continue;
      }
      try {
        const ext = await extract(path, buf.toString("utf8"));
        if (!ext) continue;
        toWrite.push({ path, sha1, extract: ext });
      } catch {
        errors.push(path);
      }
    }

    const beforeDefs = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM code_defs").get()?.n ?? 0;
    const defsByPath = new Map<string, number>();
    for (const row of this.db
      .query<{ path: string; n: number }, []>("SELECT path, COUNT(*) AS n FROM code_defs GROUP BY path")
      .all()) {
      defsByPath.set(row.path, row.n);
    }

    let replacedOrRemovedDefs = 0;
    for (const p of gone) replacedOrRemovedDefs += defsByPath.get(p) ?? 0;
    for (const item of toWrite) replacedOrRemovedDefs += defsByPath.get(item.path) ?? 0;

    let addedDefs = 0;
    for (const item of toWrite) addedDefs += item.extract.defs.length;

    const afterDefs = beforeDefs - replacedOrRemovedDefs + addedDefs;
    if (shouldAbortShrink(beforeDefs, afterDefs, deletedFiles, prevFiles.size)) {
      return {
        parsed: 0,
        removed: 0,
        unchanged: prevFiles.size,
        aborted: `shrink guard: defs would drop from ${beforeDefs} to ${afterDefs} with ${deletedFiles}/${prevFiles.size} files deleted`,
        errors,
      };
    }

    if (toWrite.length === 0 && gone.length === 0) {
      return { parsed: 0, removed: 0, unchanged, errors };
    }

    const tx = this.db.transaction(() => {
      const delFile = this.db.prepare("DELETE FROM code_files WHERE path = ?");
      const delDefs = this.db.prepare("DELETE FROM code_defs WHERE path = ?");
      const delImports = this.db.prepare("DELETE FROM code_imports WHERE path = ?");
      const delCalls = this.db.prepare("DELETE FROM code_calls WHERE path = ?");
      const clearUnresolved = this.db.prepare("UPDATE code_imports SET resolved = NULL WHERE resolved = ?");

      for (const p of gone) {
        delFile.run(p);
        delDefs.run(p);
        delImports.run(p);
        delCalls.run(p);
        clearUnresolved.run(p);
      }

      const insFile = this.db.prepare("INSERT OR REPLACE INTO code_files (path, sha1, lang) VALUES (?, ?, ?)");
      const insDef = this.db.prepare(
        "INSERT INTO code_defs (path, name, kind, parent, line, end_line, signature) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const insImp = this.db.prepare("INSERT INTO code_imports (path, line, source, resolved) VALUES (?, ?, ?, ?)");
      const insCall = this.db.prepare("INSERT INTO code_calls (path, line, callee, in_def) VALUES (?, ?, ?, ?)");

      for (const item of toWrite) {
        delDefs.run(item.path);
        delImports.run(item.path);
        delCalls.run(item.path);
        insFile.run(item.path, item.sha1, item.extract.lang);
        for (const d of item.extract.defs) {
          insDef.run(item.path, d.name, d.kind, d.parent, d.line, d.endLine, d.signature);
        }
        for (const imp of item.extract.imports) {
          insImp.run(item.path, imp.line, imp.source, resolveImport(this.root, item.path, imp.source));
        }
        for (const c of item.extract.calls) {
          insCall.run(item.path, c.line, c.callee, c.inDef);
        }
      }

      // Re-resolve relative imports that were previously unresolved (e.g. target file created later).
      const pendingImports = this.db
        .query<{ rowid: number; path: string; source: string }, []>(
          "SELECT rowid, path, source FROM code_imports WHERE resolved IS NULL AND (source LIKE './%' OR source LIKE '../%' OR source = '.' OR source = '..')",
        )
        .all();
      if (pendingImports.length) {
        const updImp = this.db.prepare("UPDATE code_imports SET resolved = ? WHERE rowid = ?");
        for (const row of pendingImports) {
          const resolved = resolveImport(this.root, row.path, row.source);
          if (resolved) updImp.run(resolved, row.rowid);
        }
      }
    });
    tx.immediate();

    return {
      parsed: toWrite.length,
      removed: gone.length,
      unchanged,
      errors,
    };
  }

  outline(path: string): CodeDef[] | null {
    const p = normPath(path);
    const indexed = this.db.query<{ path: string }, [string]>("SELECT path FROM code_files WHERE path = ?").get(p);
    if (!indexed) return null;
    return this.db
      .query<CodeDef, [string]>(
        "SELECT name, kind, parent, line, end_line AS endLine, signature FROM code_defs WHERE path = ? ORDER BY line ASC, end_line DESC",
      )
      .all(p);
  }

  defs(name: string): DefHit[] {
    const exact = this.db
      .query<DefHit, [string]>(
        "SELECT path, name, kind, parent, line, end_line AS endLine, signature FROM code_defs WHERE name = ? ORDER BY path ASC, line ASC",
      )
      .all(name);
    if (exact.length > 0) return exact;
    return this.db
      .query<DefHit, [string]>(
        "SELECT path, name, kind, parent, line, end_line AS endLine, signature FROM code_defs WHERE lower(name) = lower(?) ORDER BY path ASC, line ASC",
      )
      .all(name);
  }

  private callConfidence(callee: string, callPath: string, cache: Map<string, string[]>): { confidence: Confidence; score: number } {
    let defPaths = cache.get(callee);
    if (!defPaths) {
      defPaths = this.db
        .query<{ path: string }, [string]>("SELECT path FROM code_defs WHERE name = ?")
        .all(callee)
        .map((r) => r.path);
      cache.set(callee, defPaths);
    }
    if (defPaths.length === 0) return { confidence: "ambiguous", score: 0.2 };
    if (defPaths.length === 1) return { confidence: "inferred", score: 0.95 };
    if (defPaths.includes(callPath)) return { confidence: "inferred", score: 0.85 };
    return { confidence: "inferred", score: 0.55 };
  }

  callers(name: string, depth = 1): CallHit[] {
    const maxDepth = Math.max(1, Math.min(3, Math.floor(depth)));
    const q = this.db.query<{ path: string; line: number; callee: string; inDef: string | null }, [string]>(
      "SELECT path, line, callee, in_def AS inDef FROM code_calls WHERE callee = ? ORDER BY path ASC, line ASC",
    );
    const cache = new Map<string, string[]>();
    const seenCalls = new Set<string>();
    const seenNames = new Set<string>([name]);
    let frontier = new Set<string>([name]);
    const hits: CallHit[] = [];

    for (let level = 1; level <= maxDepth; level++) {
      const next = new Set<string>();
      for (const target of frontier) {
        for (const row of q.all(target)) {
          const key = `${row.path}\0${row.line}\0${row.callee}`;
          if (seenCalls.has(key)) continue;
          seenCalls.add(key);
          const { confidence, score } = this.callConfidence(row.callee, row.path, cache);
          hits.push({
            path: row.path,
            line: row.line,
            callee: row.callee,
            inDef: row.inDef,
            confidence,
            score,
            level,
          });
          if (row.inDef && !seenNames.has(row.inDef)) {
            seenNames.add(row.inDef);
            next.add(row.inDef);
          }
        }
      }
      if (next.size === 0) break;
      frontier = next;
    }
    return hits;
  }

  callees(name: string): CallHit[] {
    const rows = this.db
      .query<{ path: string; line: number; callee: string; inDef: string | null }, [string]>(
        "SELECT path, line, callee, in_def AS inDef FROM code_calls WHERE in_def = ? ORDER BY path ASC, line ASC",
      )
      .all(name);
    const cache = new Map<string, string[]>();
    return rows.map((row) => {
      const { confidence, score } = this.callConfidence(row.callee, row.path, cache);
      return {
        path: row.path,
        line: row.line,
        callee: row.callee,
        inDef: row.inDef,
        confidence,
        score,
      };
    });
  }

  importers(path: string): ImportHit[] {
    const p = normPath(path);
    return this.db
      .query<ImportHit, [string]>(
        "SELECT path, line, source, resolved FROM code_imports WHERE resolved = ? ORDER BY path ASC, line ASC",
      )
      .all(p);
  }

  imports(path: string): ImportHit[] {
    const p = normPath(path);
    return this.db
      .query<ImportHit, [string]>(
        "SELECT path, line, source, resolved FROM code_imports WHERE path = ? ORDER BY line ASC",
      )
      .all(p);
  }

  vocab(): string[] {
    const tokens = new Set<string>();
    for (const row of this.db.query<{ name: string }, []>("SELECT DISTINCT name FROM code_defs").all()) {
      for (const tok of splitIdentifier(row.name)) tokens.add(tok);
    }
    return [...tokens].sort();
  }

  indexedFiles(): string[] {
    return this.db.query<{ path: string }, []>("SELECT path FROM code_files ORDER BY path ASC").all().map((r) => r.path);
  }

  stats(): { files: number; defs: number; calls: number } {
    const files = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM code_files").get()?.n ?? 0;
    const defs = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM code_defs").get()?.n ?? 0;
    const calls = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM code_calls").get()?.n ?? 0;
    return { files, defs, calls };
  }
}

export async function codeIndexFor(store: KbStore): Promise<CodeIndex> {
  if (!store.root) throw new Error("codeIndexFor: store has no root");
  const idx = new CodeIndex(store.index(), store.root);
  await idx.refresh();
  return idx;
}
