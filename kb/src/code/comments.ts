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

/** True when a "/" at position i of a code line starts a regex literal (best effort, conservative). */
function regexEnd(line: string, i: number): number {
  const before = line.slice(0, i).trimEnd();
  const prev = before[before.length - 1];
  if (before !== "" && !"=(,:[!&|?{};".includes(prev) && !/(^|[^\w$])return$/.test(before)) return -1;
  let inClass = false;
  for (let j = i + 1; j < line.length; j++) {
    const c = line[j];
    if (c === "\\") j++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      let k = j + 1;
      while (k < line.length && /[a-z]/i.test(line[k])) k++;
      return k - 1;
    }
  }
  return -1;
}

type Mode = "code" | "block" | "tmpl" | "triple";

/** Comment text of each line (null when none). Tracks strings (template literals, Python triple quotes) and block comments across lines, best-effort. */
function commentsOfLines(lines: string[], st: Style): (LineComment | null)[] {
  const out: (LineComment | null)[] = [];
  let mode: Mode = "code";
  let tq = "";
  for (const line of lines) {
    const found: LineComment[] = [];
    let codeSeen = false;
    let quote = "";
    let i = 0;
    let blockStart = 0;
    let blockOpenedHere = false;
    const closeBlock = (end: number) => {
      let text = line.slice(blockStart, end);
      text = blockOpenedHere ? text.replace(/^\*+/, "") : text.replace(/^\s*\*+\s?/, "");
      found.push({ text: text.trim(), whole: false });
    };
    if (mode === "block") blockStart = 0;
    while (i < line.length) {
      if (mode === "block") {
        const end = line.indexOf("*/", i);
        if (end < 0) {
          closeBlock(line.length);
          i = line.length;
        } else {
          closeBlock(end);
          mode = "code";
          i = end + 2;
        }
        continue;
      }
      if (mode === "tmpl") {
        const c = line[i];
        if (c === "\\") i++;
        else if (c === "`") mode = "code";
        i++;
        continue;
      }
      if (mode === "triple") {
        if (line[i] === "\\") i++;
        else if (line.startsWith(tq, i)) {
          mode = "code";
          i += 2;
        }
        i++;
        continue;
      }
      const c = line[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
        i++;
        continue;
      }
      if (st.hash && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
        mode = "triple";
        tq = line.slice(i, i + 3);
        codeSeen = true;
        i += 3;
        continue;
      }
      if (c === "`" && st.slash) {
        mode = "tmpl";
        codeSeen = true;
        i++;
        continue;
      }
      if (c === '"' || c === "`" || (c === "'" && line.indexOf("'", i + 1) > 0)) {
        quote = c;
        codeSeen = true;
        i++;
        continue;
      }
      if (st.slash && c === "/" && line[i + 1] === "/") {
        found.push({ text: line.slice(i + 2).replace(/^[/!]+/, "").trim(), whole: false });
        break;
      }
      if (st.slash && c === "/" && line[i + 1] === "*") {
        mode = "block";
        blockStart = i + 2;
        blockOpenedHere = true;
        i += 2;
        // closing handled by the block branch; later segments on this line are continuation-free
        const end = line.indexOf("*/", i);
        closeBlock(end < 0 ? line.length : end);
        blockOpenedHere = false;
        if (end < 0) i = line.length;
        else {
          mode = "code";
          i = end + 2;
        }
        continue;
      }
      if (st.slash && c === "/") {
        const e = regexEnd(line, i);
        codeSeen = true;
        i = e >= 0 ? e + 1 : i + 1;
        continue;
      }
      if (st.hash && c === "#" && (i === 0 || /[\s;]/.test(line[i - 1]))) {
        found.push({ text: line.slice(i + 1).replace(/^#+/, "").trim(), whole: false });
        break;
      }
      if (st.dash && c === "-" && line[i + 1] === "-") {
        found.push({ text: line.slice(i + 2).trim(), whole: false });
        break;
      }
      if (!/\s/.test(c)) codeSeen = true;
      i++;
    }
    for (const f of found) f.whole = !codeSeen;
    out.push(found.find((f) => TAG_RE.test(f.text)) ?? found[0] ?? null);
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

/** Stable per path + tag + first-sentence text (+ occurrence index when identical ones repeat in a file): wording edits of continuation lines update in place. */
export function harvestId(h: HarvestedComment, occurrence = 0): string {
  const hash = createHash("sha1").update(`${h.path}\0${h.tag}\0${harvestTitle(h.text)}`).digest("hex").slice(0, 8);
  const occ = occurrence > 0 ? `-${occurrence + 1}` : "";
  return `harvest-${h.tag.toLowerCase()}-${slug(h.path).slice(0, 40).replace(/-+$/, "")}-${hash}${occ}`;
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
  const seen = new Map<string, number>();
  for (const h of hs) {
    const base = harvestId(h);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const id = harvestId(h, n);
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
  /** ids owned by a non-harvest entry (human/orchestrator/...): left untouched. */
  skippedProtected: string[];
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
  const all = store.load();
  const byId = new Map(all.map((e) => [e.id, e]));
  const isHarvest = (e: Entry) => e.source === "comment" && !!e.tags?.includes("harvested");
  const scope = opts.files ? new Set(opts.files) : null;
  const existing = all.filter((e) => isHarvest(e) && (!scope || (e.paths ?? []).some((p) => scope.has(p))));
  const keep = new Set(entries.map((e) => e.id));
  const deleted = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
  const skippedProtected: string[] = [];
  let written = 0;
  let unchanged = 0;
  for (const e of entries) {
    const prev = byId.get(e.id);
    if (prev && !isHarvest(prev)) {
      skippedProtected.push(e.id);
      continue;
    }
    if (prev && same(prev, e)) {
      unchanged++;
      continue;
    }
    written++;
    if (opts.dryRun) continue;
    store.put({ ...e, author: "harvest", source: "comment", confidence: "extracted" } as Parameters<KbStore["put"]>[0]);
  }
  if (!opts.dryRun && deleted.length) store.delete(deleted);
  return { entries, written, unchanged, deleted, skippedProtected };
}
