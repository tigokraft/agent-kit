// Text rendering shared by the MCP tools and the CLI.
import { readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  CHARS_PER_TOKEN,
  DEFAULT_BUDGET_TOKENS,
  formatCalls,
  formatDefs,
  formatImports,
  formatOutline,
  type CallHit,
  type DefHit,
  type OutlineNote,
} from "./code/budget.ts";
import { codeIndexFor, CodeIndex, splitIdentifier } from "./code/index.ts";
import { findSections, formatSections } from "./code/sections.ts";
import { deadEnds, needsCheck, needsCheckMark, renderDeadEnds } from "./feedback.ts";
import { listSourceFiles } from "./ops.ts";
import { type Entry, type KbStore, type StaleProblem, type SearchHit } from "./store.ts";

export function staleMark(problems: StaleProblem[]): string {
  return problems.length ? ` [STALE: ${problems.map((p) => `${p.path} (${p.state})`).join(", ")}]` : "";
}

/** `[scope] id · type · title [STALE: ...]` (the CLI omits the type). */
export function headline(store: KbStore, e: Entry, opts: { type?: boolean } = {}): string {
  const parts = [e.id, ...(opts.type === false ? [] : [e.type]), e.title];
  return `[${store.scope}] ${parts.join(" · ")}${staleMark(store.staleOf(e))}${needsCheckMark(store, e)}`;
}

export function metaLine(e: Entry): string {
  const parts: string[] = [];
  if (e.tags?.length) parts.push(`tags: ${e.tags.join(", ")}`);
  if (e.paths?.length) parts.push(`paths: ${e.paths.join(", ")}`);
  parts.push(`updated: ${e.updated.slice(0, 10)} by ${e.author}`);
  let line = parts.join(" | ");
  const prov = [e.confidence, e.source, e.verified ? `verified ${e.verified.slice(0, 10)}` : undefined].filter(Boolean);
  if (prov.length) line += ` · ${prov.join(" · ")}`;
  return line;
}

export function renderEntry(store: KbStore, e: Entry): string {
  return `${headline(store, e)}\n${metaLine(e)}\n${e.body}`;
}

export function renderGet(found: { store: KbStore; entry: Entry }[], missing: string[]): string {
  const blocks = found.map((f) => renderEntry(f.store, f.entry));
  if (missing.length) blocks.push(`not found: ${missing.join(", ")}`);
  return blocks.join("\n\n---\n\n") || "not found";
}

export function renderSearch(hits: { store: KbStore; hit: SearchHit }[], opts: { type?: boolean } = {}): string {
  if (!hits.length) return "No matches.";
  return hits.map(({ store, hit }) => `${headline(store, hit.entry, opts)}\n  ${hit.snippet}`).join("\n");
}

/** Repo overview: header, the map entry, then `- id: title` grouped by type. */
export function renderMap(store: KbStore): string {
  const entries = store.load();
  const stale = store.stale(entries);
  const staleIds = new Set(stale.map((s) => s.entry.id));
  const checkIds = needsCheck(store, entries);
  const counts = `${stale.length ? `, ${stale.length} stale` : ""}${checkIds.size ? `, ${checkIds.size} need check` : ""}`;
  const head =
    store.scope === "global" ? `# global: ${entries.length} entries${counts}` : `# repo ${store.name}: ${entries.length} entries${counts}`;
  const out = [head];
  const map = entries.find((e) => e.id === "map-repo") ?? entries.find((e) => e.type === "map");
  if (map) out.push(`${map.id} · ${map.type} · ${map.title}\n${metaLine(map)}\n${map.body}`);
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    if (e === map) continue;
    (groups.get(e.type) ?? groups.set(e.type, []).get(e.type)!).push(e);
  }
  for (const type of [...groups.keys()].sort()) {
    const list = groups.get(type)!.sort((a, b) => (a.id < b.id ? -1 : 1));
    out.push(`## ${type} (${list.length})\n${list.map((e) => `- ${e.id}: ${e.title}${staleIds.has(e.id) ? " [STALE]" : ""}${checkIds.has(e.id) ? " [NEEDS CHECK]" : ""}`).join("\n")}`);
  }
  const dead = renderDeadEnds(deadEnds(store));
  if (dead) out.push(dead);
  return out.join("\n\n");
}

export function renderStale(store: KbStore): string {
  const stale = store.stale();
  const checks = [...needsCheck(store)];
  if (!stale.length && !checks.length) return "No stale entries.";
  const lines = stale.map(
    ({ entry, problems }) => `- ${entry.id} · ${entry.type} · ${entry.title} — ${problems.map((p) => `${p.path} (${p.state})`).join(", ")}`,
  );
  if (checks.length) {
    lines.push("marked wrong, needs check:");
    const byId = new Map(store.load().map((e) => [e.id, e]));
    for (const [id, f] of checks) lines.push(`- ${id} · ${byId.get(id)?.title ?? ""}${f.note ? ` — ${f.note}` : ""}`);
  }
  return lines.join("\n");
}

function normRepoPath(root: string, p: string): string | null {
  const absRoot = resolve(root);
  const absPath = resolve(absRoot, p.trim());
  const rel = relative(absRoot, absPath);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const posixRel = (sep === "/" ? rel : rel.split(sep).join("/")).replace(/\/+$/, "");
  return posix.normalize(posixRel || ".");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatMentionsLine(total: number, mentions: string[]): string {
  if (total === 0) return "text-only mentions: 0";
  return mentions.length > 0
    ? `text-only mentions: ${total} (${mentions.join(", ")})`
    : `text-only mentions: ${total}`;
}

function collectTextOnlyMentions(
  root: string,
  files: string[],
  name: string,
  hits: CallHit[],
): { total: number; mentions: string[] } {
  if (!name) return { total: 0, mentions: [] };
  const reportedByFile = new Map<string, Set<number>>();
  for (const h of hits) {
    let set = reportedByFile.get(h.path);
    if (!set) {
      set = new Set<number>();
      reportedByFile.set(h.path, set);
    }
    set.add(h.line);
  }
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`);
  let total = 0;
  const mentions: string[] = [];
  for (const filePath of files) {
    let raw: string;
    try {
      raw = readFileSync(join(root, filePath), "utf8");
    } catch {
      continue;
    }
    if (!raw.includes(name)) continue;
    const lines = raw.split(/\r?\n/);
    const reportedLines = reportedByFile.get(filePath);
    if (reportedLines && reportedLines.size >= lines.length) continue;
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      if (reportedLines?.has(lineNo)) continue;
      if (re.test(lines[i])) {
        total++;
        if (mentions.length < 10) mentions.push(`${filePath}:L${lineNo}`);
      }
    }
  }
  return { total, mentions };
}

export async function renderOutline(store: KbStore, path: string, budget?: number): Promise<string> {
  if (!store.root) return "Not inside a repo.";
  const p = normRepoPath(store.root, path);
  if (p === null) return "path outside repo";
  const idx = await codeIndexFor(store);
  const defs = idx.outline(p);
  const fileEntry = store.load().find((e) => e.type === "file" && e.paths?.includes(p));
  const note: OutlineNote | undefined = fileEntry
    ? {
        id: fileEntry.id,
        title: fileEntry.title,
        body: fileEntry.body,
        stale: store.staleOf(fileEntry).length > 0,
      }
    : undefined;
  if (defs === null && !note) return `Not in code index: ${p}`;
  return formatOutline(p, defs ?? [], note, budget);
}

export async function renderDef(store: KbStore, name: string, budget?: number): Promise<string> {
  if (!store.root) return "Not inside a repo.";
  const idx = await codeIndexFor(store);
  const hits = idx.defs(name);
  const notesByPath = new Map<string, string>();
  if (hits.length > 0) {
    const hitPaths = new Set(hits.map((h) => h.path));
    for (const e of store.load()) {
      if (e.type !== "file" || !e.paths) continue;
      for (const p of e.paths) {
        if (hitPaths.has(p) && !notesByPath.has(p)) notesByPath.set(p, e.title);
      }
    }
  }
  return formatDefs(name, hits, notesByPath, budget);
}

export async function renderCallers(store: KbStore, name: string, depth = 1, budget?: number): Promise<string> {
  if (!store.root) return "Not inside a repo.";
  const idx = await codeIndexFor(store);
  const hits = idx.callers(name, depth);
  const { total, mentions } = collectTextOnlyMentions(store.root, idx.indexedFiles(), name, hits);
  const budgetTokens = budget ?? DEFAULT_BUDGET_TOKENS;
  const maxChars = Math.max(0, Math.floor(budgetTokens * CHARS_PER_TOKEN));
  const shown = [...mentions];
  let mentionLine = formatMentionsLine(total, shown);
  while (shown.length > 0 && 1 + mentionLine.length > maxChars) {
    shown.pop();
    mentionLine = formatMentionsLine(total, shown);
  }
  let callsBudget = Math.max(0, Math.floor((maxChars - 1 - mentionLine.length) / CHARS_PER_TOKEN));
  let formatted = formatCalls(`callers of ${name}`, hits, callsBudget);
  while (shown.length > 0 && formatted.length + 1 + mentionLine.length > maxChars) {
    shown.pop();
    mentionLine = formatMentionsLine(total, shown);
    callsBudget = Math.max(0, Math.floor((maxChars - 1 - mentionLine.length) / CHARS_PER_TOKEN));
    formatted = formatCalls(`callers of ${name}`, hits, callsBudget);
  }
  return `${formatted}\n${mentionLine}`;
}

export async function renderCallees(store: KbStore, name: string, budget?: number): Promise<string> {
  if (!store.root) return "Not inside a repo.";
  const idx = await codeIndexFor(store);
  return formatCalls(`callees of ${name}`, idx.callees(name), budget);
}

export async function renderImporters(store: KbStore, path: string, budget?: number): Promise<string> {
  if (!store.root) return "Not inside a repo.";
  const p = normRepoPath(store.root, path);
  if (p === null) return "path outside repo";
  const idx = await codeIndexFor(store);
  return formatImports(`importers of ${p}`, idx.importers(p), budget);
}

export async function renderImports(store: KbStore, path: string, budget?: number): Promise<string> {
  if (!store.root) return "Not inside a repo.";
  const p = normRepoPath(store.root, path);
  if (p === null) return "path outside repo";
  const idx = await codeIndexFor(store);
  return formatImports(`imports of ${p}`, idx.imports(p), budget);
}

export function renderSection(store: KbStore, heading: string, budget?: number): string {
  if (!store.root) return "Not inside a repo.";
  const mdFiles = listSourceFiles(store.root).filter((p) => p.toLowerCase().endsWith(".md"));
  return formatSections(findSections(store.root, heading, mdFiles), budget);
}

export async function renderCodeStats(store: KbStore): Promise<string> {
  if (!store.root) return "Not inside a repo.";
  const idx = new CodeIndex(store.index(), store.root);
  const res = await idx.refresh();
  const s = idx.stats();
  const errSuffix = res.errors.length ? ` errors=${res.errors.join(",")}` : "";
  const abortSuffix = res.aborted ? ` aborted=${res.aborted}` : "";
  return [
    `code index: ${s.files} files, ${s.defs} defs, ${s.calls} calls`,
    `refresh: parsed=${res.parsed} removed=${res.removed} unchanged=${res.unchanged}${abortSuffix}${errSuffix}`,
  ].join("\n");
}

function collectStoreVocab(stores: KbStore[], out: Set<string>): void {
  for (const store of stores) {
    for (const e of store.load()) {
      const text = [e.title, e.body, ...(e.tags ?? []), ...(e.paths ?? [])].join(" ");
      for (const tok of text.toLowerCase().match(/[\p{L}\p{N}]{3,30}/gu) ?? []) {
        out.add(tok);
      }
      for (const raw of text.split(/[^A-Za-z0-9_$]+/)) {
        for (const part of splitIdentifier(raw)) out.add(part);
      }
    }
  }
}

function commonPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function suggestWords(query: string, vocab: Iterable<string>): string[] {
  const qTokens = new Set<string>(
    (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 3),
  );
  for (const raw of query.split(/[^A-Za-z0-9_$]+/)) {
    for (const part of splitIdentifier(raw)) qTokens.add(part);
  }
  if (qTokens.size === 0) return [];

  const ranked: { tok: string; prefix: number; contains: number; dist: number }[] = [];
  for (const tok of vocab) {
    let bestPrefix = 0;
    let bestContains = 0;
    let bestDist = Infinity;
    for (const qt of qTokens) {
      const p = commonPrefixLen(tok, qt);
      const prefix = p >= 3 ? p : 0;
      const contains = qt.length >= 3 && tok.includes(qt) ? 1 : 0;
      if (prefix === 0 && contains === 0) continue;
      if (prefix > bestPrefix) bestPrefix = prefix;
      if (contains > bestContains) bestContains = contains;
      const dist = Math.abs(tok.length - qt.length);
      if (dist < bestDist) bestDist = dist;
    }
    if (bestPrefix >= 3 || bestContains > 0) {
      ranked.push({ tok, prefix: bestPrefix, contains: bestContains, dist: bestDist });
    }
  }

  ranked.sort(
    (a, b) =>
      b.prefix - a.prefix ||
      b.contains - a.contains ||
      a.dist - b.dist ||
      (a.tok < b.tok ? -1 : a.tok > b.tok ? 1 : 0),
  );
  return ranked.slice(0, 12).map((r) => r.tok);
}

const STOP_WORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our", "out",
  "has", "his", "how", "its", "may", "new", "now", "old", "see", "two", "way", "who", "did", "get", "let",
  "put", "say", "she", "too", "use", "with", "from", "this", "that", "have", "they", "will", "what", "when",
  "make", "like", "time", "just", "know", "take", "into", "year", "your", "good", "some", "them", "than",
  "then", "look", "only", "come", "over", "such", "also", "back", "work", "well", "even", "want", "give",
  "most", "find", "here", "many", "must", "much", "more", "very", "were", "been", "each", "which", "their",
  "there", "where", "about", "would", "could", "should", "these", "those", "other", "being", "after",
  "first", "still", "under", "while", "never", "before", "through", "between", "because", "without",
  "against",
]);

function looksLikeIdentifier(tok: string): boolean {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tok)) return false;
  if (STOP_WORDS.has(tok.toLowerCase())) return false;
  return tok.length >= 3 || tok.includes("_") || tok.includes("$") || /[a-z][A-Z]/.test(tok);
}

export async function renderSearchWithCode(
  stores: KbStore[],
  repoStore: KbStore | null,
  hits: { store: KbStore; hit: SearchHit }[],
  query?: string,
  opts: { type?: boolean; path?: string } = {},
): Promise<string> {
  const trimmed = query?.trim() ?? "";
  if (!repoStore || !trimmed) {
    return renderSearch(hits, opts);
  }

  const idx = await codeIndexFor(repoStore);
  const idTokens = [...new Set(trimmed.split(/[^A-Za-z0-9_$]+/).filter(looksLikeIdentifier))];
  const pathFilter =
    opts.path && repoStore.root ? normRepoPath(repoStore.root, opts.path) : opts.path?.replace(/^\.\//, "").replace(/\/+$/, "");
  const seen = new Set<string>();
  const symHits: DefHit[] = [];
  if (pathFilter !== null) {
    for (const tok of idTokens) {
      for (const d of idx.defs(tok)) {
        if (d.name !== tok) continue;
        if (pathFilter && pathFilter !== "." && d.path !== pathFilter && !d.path.startsWith(`${pathFilter}/`)) {
          continue;
        }
        const key = `${d.path}\0${d.line}\0${d.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        symHits.push(d);
        if (symHits.length >= 5) break;
      }
      if (symHits.length >= 5) break;
    }
  }

  if (hits.length === 0 && symHits.length === 0) {
    const vocab = new Set<string>(idx.vocab());
    collectStoreVocab(stores, vocab);
    const words = suggestWords(trimmed, vocab);
    const base = renderSearch(hits, opts);
    return words.length > 0 ? `${base}\nno hits; closest index words: ${words.join(", ")}` : base;
  }

  const symBlock = symHits.length > 0
    ? `symbols:\n${symHits.map((d) => `${d.path}:L${d.line} ${d.kind} ${d.name}`).join("\n")}`
    : "";

  if (hits.length === 0) return symBlock;
  const noteBlock = renderSearch(hits, opts);
  return symBlock ? `${noteBlock}\n\n${symBlock}` : noteBlock;
}
