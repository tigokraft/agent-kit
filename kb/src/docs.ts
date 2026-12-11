// kb docs: docs pass over README/docs/plans/ADRs/SKILL.md/CLAUDE.md/AGENTS.md/GEMINI.md via the fan-out engine.
import { createHash } from "node:crypto";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { listSourceFiles } from "./ops.ts";
import { type KbStore, kbHome, slug } from "./store.ts";
import { DOCS_ITEM_TYPES, type DocsItem, docsPassSpec, repoDirs, repoFiles } from "./specs/docs-pass.ts";
import { resolveChain } from "./workers/config.ts";
import { runFanout } from "./workers/fanout.ts";
import type { Effort } from "./workers/types.ts";

const SKIP_SEGS = new Set(["node_modules", ".kb", ".worktrees", "vendor", ".git"]);
const NAMED = new Set(["SKILL.md", "CLAUDE.md", "AGENTS.md", "GEMINI.md"]);

export function isDocFile(path: string): boolean {
  const segs = path.split("/");
  if (segs.some((s) => SKIP_SEGS.has(s))) return false;
  if (path.startsWith(".claude/worktrees/")) return false;
  const name = basename(path);
  const lower = name.toLowerCase();
  if (NAMED.has(name) || /^readme(\.(md|mdx|txt|rst))?$/.test(lower)) return true;
  if (!lower.endsWith(".md")) return false;
  if (path.startsWith("docs/")) return true;
  return segs.slice(0, -1).some((s) => s === "plans" || s === "adr" || s === "decisions");
}

export function findDocFiles(root: string): string[] {
  return listSourceFiles(root).filter(isDocFile);
}

export interface DocsOptions {
  providers?: string[];
  model?: string;
  force?: boolean;
  effort?: Effort;
  files?: string[];
}

export interface DocsReport {
  files: number;
  written: string[];
  deleted: string[];
  skippedProtected: string[];
  droppedPaths: string[];
  partialFiles: string[];
  cached: number;
  aborted?: string;
  runDir?: string;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const srcOf = (e: unknown) => (e as { source?: string }).source;

export function docEntryId(item: DocsItem): string {
  const norm = item.title.trim().toLowerCase().replace(/\s+/g, " ");
  const th = sha1(`${item.type}\0${norm}`).slice(0, 6);
  return `docs-${item.type}-${slug(item.title).slice(0, 50).replace(/-+$/, "")}-${th}${sha1(item.sourceFile).slice(0, 6)}`;
}

/** Repo-relative form of a model-returned path, or null when it is absolute or resolves outside the repo. */
export function safeRepoPath(root: string, raw: string): string | null {
  const q = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!q || isAbsolute(q)) return null;
  const abs = resolve(root, q);
  const rel = relative(root, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  if (existsSync(abs)) {
    try {
      const rr = relative(realpathSync(root), realpathSync(abs));
      if (rr === ".." || rr.startsWith(`..${sep}`) || isAbsolute(rr)) return null;
    } catch {
      return null;
    }
  }
  return rel.split(sep).join("/") || null;
}

function docsContext(root: string): [string[], string[]] {
  const { files, capped } = repoFiles(root);
  return [capped || files.length === 0 ? repoDirs(root) : [], files];
}

export async function runDocs(store: KbStore, opts: DocsOptions = {}): Promise<DocsReport> {
  const root = store.root;
  if (!root) throw new Error("docs needs a repo");
  const chain = resolveChain(opts.providers, root);
  const files = opts.files ?? findDocFiles(root);
  const report: DocsReport = {
    files: files.length,
    written: [],
    deleted: [],
    skippedProtected: [],
    droppedPaths: [],
    partialFiles: [],
    cached: 0,
  };
  const cacheDir = join(kbHome(), "cache", "fanout", "docs-pass", sha1(root).slice(0, 12));
  if (opts.force) rmSync(cacheDir, { recursive: true, force: true });
  const res = await runFanout({
    spec: docsPassSpec(...docsContext(root)),
    files,
    root,
    chain,
    cacheDir,
    ...(opts.model ? { models: { [chain[0]]: opts.model } } : {}),
    ...(opts.effort ? { efforts: { [chain[0]]: opts.effort } } : {}),
  });
  if (res.aborted) {
    report.aborted = res.aborted;
    report.runDir = res.runDir;
    return report;
  }
  if (res.runDir) report.runDir = res.runDir;
  const status = new Map(res.perFile.map((p) => [p.path, p.status]));
  report.cached = res.perFile.filter((p) => p.status === "cached").length;
  report.partialFiles = res.perFile.filter((p) => p.status === "partial").map((p) => p.path);

  const all = store.load();
  const byId = new Map(all.map((e) => [e.id, e]));
  const fresh = new Map<string, Set<string>>(); // doc -> ids produced this run

  for (const raw of res.items) {
    const it = raw as unknown as DocsItem;
    const doc = it.sourceFile;
    const st = status.get(doc);
    if (!st || st === "unread") continue;
    if (!(DOCS_ITEM_TYPES as readonly string[]).includes(it.type) || !it.title?.trim() || !it.body?.trim()) continue;
    const ids = fresh.get(doc) ?? fresh.set(doc, new Set()).get(doc)!;
    const id = docEntryId(it);
    ids.add(id);
    const prev = byId.get(id);
    if (prev && srcOf(prev) !== "docs-pass") {
      report.skippedProtected.push(id);
      continue;
    }
    const paths: string[] = [];
    for (const p of Array.isArray(it.paths) ? it.paths : []) {
      const raw = String(p).trim();
      if (!raw) continue;
      const q = safeRepoPath(root, raw);
      if (q === null) report.droppedPaths.push(`${doc}: ${raw} (outside repo)`);
      else if (existsSync(join(root, q))) {
        if (!paths.includes(q)) paths.push(q);
      } else report.droppedPaths.push(`${doc}: ${q}`);
    }
    const partial = st === "partial";
    const planned = it.status === "planned";
    const title = planned && !/^planned:/i.test(it.title.trim()) ? `Planned: ${it.title.trim()}` : it.title.trim();
    store.put({
      id,
      type: it.type,
      title,
      body: it.body.trim(),
      paths,
      tags: ["docs-pass", `doc:${doc}`, ...(planned ? ["planned"] : [])],
      author: "docs-pass",
      source: "docs-pass",
      confidence: partial ? "ambiguous" : planned || it.confidence === "inferred" ? "inferred" : "extracted",
    });
    report.written.push(id);
  }

  // Replace-on-re-extract: drop docs-pass entries of docs that were re-read and no longer produce them,
  // and of docs that no longer exist. Docs that were unread keep their entries.
  const current = new Set(files);
  const stale: string[] = [];
  for (const e of store.load()) {
    if (srcOf(e) !== "docs-pass") continue;
    const tag = e.tags?.find((t) => t.startsWith("doc:"));
    if (!tag) continue;
    const doc = tag.slice(4);
    const st = status.get(doc);
    const gone = !current.has(doc) && !existsSync(join(root, doc));
    const reread = st === "ok" || st === "cached";
    if ((gone || reread) && !(fresh.get(doc)?.has(e.id) ?? false)) stale.push(e.id);
  }
  if (stale.length) report.deleted = store.delete(stale).deleted;
  return report;
}

export function renderDocsReport(r: DocsReport): string {
  if (r.aborted) return `docs aborted: ${r.aborted}\nrun dir kept: ${r.runDir ?? "(none)"}\nnothing written`;
  const out = [
    `docs: ${r.files} files (${r.cached} cached), ${r.written.length} entries written, ${r.deleted.length} deleted`,
  ];
  if (r.skippedProtected.length) out.push(`skipped (human/orchestrator entry exists): ${r.skippedProtected.join(", ")}`);
  if (r.droppedPaths.length) out.push(`dropped nonexistent paths:\n${r.droppedPaths.map((p) => `  ${p}`).join("\n")}`);
  if (r.partialFiles.length) out.push(`partial coverage (confidence ambiguous): ${r.partialFiles.join(", ")}`);
  if (r.runDir) out.push(`run dir kept: ${r.runDir}`);
  return out.join("\n");
}
