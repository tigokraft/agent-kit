// Deterministic harvesting of tagged comments (WHY:, NOTE:, HACK:, FIXME:, SAFETY:, INVARIANT:). No LLM.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { listSourceFiles } from "../ops.ts";
import type { Entry, KbStore } from "../store.ts";
import { slug } from "../store.ts";
import { GENERATED_DIRS } from "./index.ts";
import { langOf } from "./parse.ts";

export const COMMENT_TAGS = ["WHY", "NOTE", "HACK", "FIXME", "SAFETY", "INVARIANT"] as const;
export type CommentTag = (typeof COMMENT_TAGS)[number];

export interface HarvestedComment {
  path: string;
  line: number;
  tag: CommentTag;
  text: string;
}

interface Style {
  slash: boolean;
  hash: boolean;
  dash: boolean;
}

const HASH_EXT = new Set([".py", ".sh", ".bash", ".zsh", ".rb"]);
const DASH_EXT = new Set([".sql", ".lua"]);

function styleOf(path: string): Style | null {
  if (langOf(path)) return { slash: true, hash: false, dash: false };
  const e = extname(path).toLowerCase();
  if (HASH_EXT.has(e)) return { slash: false, hash: true, dash: false };
  if (DASH_EXT.has(e)) return { slash: false, hash: false, dash: true };
  return null;
}

const TAG_RE = new RegExp(`^(${COMMENT_TAGS.join("|")})(?:\\([^)]*\\))?\\s*:\\s*(.*)$`);

interface LineComment {
  text: string;
  /** true when the line holds nothing but the comment. */
  whole: boolean;
}

/** Comment text of each line (null when none). Tracks string literals and block comments best-effort. */
function commentsOfLines(lines: string[], st: Style): (LineComment | null)[] {
  const out: (LineComment | null)[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (inBlock) {
      const end = line.indexOf("*/");
      const body = end >= 0 ? line.slice(0, end) : line;
      if (end >= 0) inBlock = false;
      out.push({ text: body.replace(/^\s*\*+\s?/, "").trim(), whole: true });
      continue;
    }
    let quote = "";
    let found: LineComment | null = null;
    for (let i = 0; i < line.length && !found; i++) {
      const c = line[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
        continue;
      }
      const whole = line.slice(0, i).trim() === "";
      if (c === '"' || c === "`" || (c === "'" && line.indexOf("'", i + 1) > 0)) {
        quote = c;
      } else if (st.slash && c === "/" && line[i + 1] === "/") {
        found = { text: line.slice(i + 2).replace(/^[/!]+/, "").trim(), whole };
      } else if (st.slash && c === "/" && line[i + 1] === "*") {
        const rest = line.slice(i + 2);
        const end = rest.indexOf("*/");
        if (end < 0) inBlock = true;
        found = { text: (end >= 0 ? rest.slice(0, end) : rest).replace(/^\*+/, "").trim(), whole };
      } else if (st.hash && c === "#" && (i === 0 || /[\s;]/.test(line[i - 1]))) {
        found = { text: line.slice(i + 1).replace(/^#+/, "").trim(), whole };
      } else if (st.dash && c === "-" && line[i + 1] === "-") {
        found = { text: line.slice(i + 2).trim(), whole };
      }
    }
    out.push(found);
  }
  return out;
}

export function harvestText(path: string, content: string): HarvestedComment[] {
  const st = styleOf(path);
  if (!st) return [];
  const cs = commentsOfLines(content.split("\n"), st);
  const res: HarvestedComment[] = [];
  let cur: HarvestedComment | null = null;
  let open = false;
  cs.forEach((c, i) => {
    if (!c) {
      open = false;
      return;
    }
    const m = TAG_RE.exec(c.text);
    if (m) {
      cur = { path, line: i + 1, tag: m[1] as CommentTag, text: m[2].trim() };
      res.push(cur);
      open = c.whole;
      return;
    }
    if (cur && open && c.whole && c.text) {
      cur.text = `${cur.text} ${c.text}`.trim();
      return;
    }
    open = false;
  });
  return res.filter((h) => h.text);
}

export function harvestComments(root: string, files?: string[]): HarvestedComment[] {
  const list = (files ?? listSourceFiles(root)).filter((p) => !p.split("/").some((s) => GENERATED_DIRS.has(s)));
  const out: HarvestedComment[] = [];
  for (const p of list) {
    if (!styleOf(p)) continue;
    let content: string;
    try {
      content = readFileSync(join(root, p), "utf8");
    } catch {
      continue;
    }
    out.push(...harvestText(p, content));
  }
  return out;
}

// ---- kb harvest ---------------------------------------------------------------------------

export function harvestTitle(text: string): string {
  const m = /^(.+?[.!?])(\s|$)/.exec(text);
  let t = (m ? m[1] : text).trim();
  if (t.length > 90) t = `${t.slice(0, 89).trimEnd()}…`;
  return t;
}

/** Stable per path + tag + first-sentence text: wording edits of continuation lines update in place. */
export function harvestId(h: HarvestedComment): string {
  const hash = createHash("sha1").update(`${h.path}\0${h.tag}\0${harvestTitle(h.text)}`).digest("hex").slice(0, 8);
  return `harvest-${h.tag.toLowerCase()}-${slug(h.path).slice(0, 40).replace(/-+$/, "")}-${hash}`;
}

export interface HarvestEntry {
  id: string;
  type: "gotcha" | "decision" | "note";
  title: string;
  body: string;
  paths: string[];
  tags: string[];
}

export function harvestEntries(hs: HarvestedComment[]): HarvestEntry[] {
  const byId = new Map<string, HarvestEntry>();
  for (const h of hs) {
    const id = harvestId(h);
    byId.set(id, {
      id,
      type: h.tag === "WHY" ? "decision" : h.tag === "NOTE" ? "note" : "gotcha",
      title: harvestTitle(h.text),
      body: `${h.tag}: ${h.text}\n\n${h.path}:${h.line}`,
      paths: [h.path],
      tags: ["harvested", h.tag.toLowerCase()],
    });
  }
  return [...byId.values()];
}

export interface HarvestResult {
  entries: HarvestEntry[];
  written: number;
  unchanged: number;
  deleted: string[];
}

const same = (a: Entry, e: HarvestEntry) =>
  a.type === e.type &&
  a.title === e.title &&
  a.body === e.body &&
  JSON.stringify(a.paths ?? []) === JSON.stringify(e.paths) &&
  JSON.stringify(a.tags ?? []) === JSON.stringify(e.tags);

export function runHarvest(store: KbStore, opts: { dryRun?: boolean; files?: string[] } = {}): HarvestResult {
  if (!store.root) throw new Error("harvest needs a repo");
  const entries = harvestEntries(harvestComments(store.root, opts.files));
  // TODO(p3-merge): Entry.source comes from slice 1.
  const existing = store.load().filter((e) => (e as { source?: string }).source === "comment" && e.tags?.includes("harvested"));
  const have = new Map(existing.map((e) => [e.id, e]));
  const keep = new Set(entries.map((e) => e.id));
  const deleted = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
  let written = 0;
  let unchanged = 0;
  for (const e of entries) {
    const prev = have.get(e.id);
    if (prev && same(prev, e)) {
      unchanged++;
      continue;
    }
    written++;
    if (opts.dryRun) continue;
    store.put({ ...e, author: "harvest", source: "comment", confidence: "extracted" } as Parameters<KbStore["put"]>[0]);
  }
  if (!opts.dryRun && deleted.length) store.delete(deleted);
  return { entries, written, unchanged, deleted };
}
