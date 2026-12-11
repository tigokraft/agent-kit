// Feedback loop: agents mark KB entries/answers useful, wrong or a dead end. Append-only `feedback.jsonl` next to
// kb.jsonl (committed, merged with union); kb.jsonl itself is never rewritten by feedback.
//   wrong     -> the entry is flagged NEEDS CHECK until it is updated (kb_put) or later marked useful
//   dead_end  -> the query is listed in kb_map under "known dead ends" so the next agent does not repeat it
//   useful    -> clears a NEEDS CHECK flag / a dead end for the same id / query
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Entry, type KbStore, type OpenedKb, storesFor } from "./store.ts";

export const OUTCOMES = ["useful", "wrong", "dead_end"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface Feedback {
  ts: string;
  outcome: Outcome;
  /** Entry id the outcome is about. */
  id?: string;
  /** The search/question the outcome is about (dead ends are keyed by it). */
  query?: string;
  note?: string;
  author: string;
}

export function feedbackFile(store: KbStore): string {
  return join(store.dir, "feedback.jsonl");
}

const MAX_NOTE = 500;
const MAX_QUERY = 200;

function oneLine(s: string, max: number): string {
  return s.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Normalised key for matching dead ends: case and spacing never make a repeat look new. */
export function queryKey(q: string): string {
  return oneLine(q, MAX_QUERY).toLowerCase();
}

export function isOutcome(v: unknown): v is Outcome {
  return typeof v === "string" && (OUTCOMES as readonly string[]).includes(v);
}

function ensureAttributes(store: KbStore): void {
  mkdirSync(store.dir, { recursive: true });
  const ga = join(store.dir, ".gitattributes");
  const line = "feedback.jsonl merge=union";
  const cur = existsSync(ga) ? readFileSync(ga, "utf8") : "";
  if (!cur.split("\n").includes(line)) writeFileSync(ga, `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}${line}\n`);
}

/**
 * Record one feedback line. `wrong` needs an entry id that exists in this store; `useful` and `dead_end` need an
 * id or a query. Returns the stored record.
 */
export function addFeedback(
  store: KbStore,
  input: { outcome: Outcome; id?: string; query?: string; note?: string; author?: string },
  now: Date = new Date(),
): Feedback {
  if (!isOutcome(input.outcome)) throw new Error(`outcome must be one of: ${OUTCOMES.join(", ")}`);
  const id = input.id?.trim() || undefined;
  const query = input.query ? oneLine(input.query, MAX_QUERY) || undefined : undefined;
  if (!id && !query) throw new Error("feedback needs an entry id or a query");
  if (input.outcome === "wrong" && !id) throw new Error('outcome "wrong" needs the id of the entry that was wrong');
  if (id && !store.load().some((e) => e.id === id)) throw new Error(`no entry "${id}" in the ${store.scope} KB`);
  const fb: Feedback = {
    ts: now.toISOString(),
    outcome: input.outcome,
    ...(id ? { id } : {}),
    ...(query ? { query } : {}),
    ...(input.note?.trim() ? { note: oneLine(input.note, MAX_NOTE) } : {}),
    author: input.author?.trim() || "agent",
  };
  ensureAttributes(store);
  appendFileSync(feedbackFile(store), JSON.stringify(fb) + "\n");
  return fb;
}

const cache = new Map<string, { sig: string; list: Feedback[] }>();

/** All feedback of a store, oldest first. Unreadable lines are skipped (a merge or a bad write must not break kb_map). */
export function loadFeedback(store: KbStore): Feedback[] {
  const file = feedbackFile(store);
  if (!existsSync(file)) return [];
  const st = statSync(file);
  const sig = `${st.mtimeMs}:${st.size}`;
  const hit = cache.get(file);
  if (hit?.sig === sig) return hit.list;
  const list: Feedback[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const f = JSON.parse(line) as Feedback;
      if (f && isOutcome(f.outcome) && typeof f.ts === "string" && (f.id || f.query)) list.push(f);
    } catch {
      // skip
    }
  }
  list.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  cache.set(file, { sig, list });
  return list;
}

/** Entries flagged NEEDS CHECK: latest feedback for the id is `wrong` and the entry was not updated after it. */
export function needsCheck(store: KbStore, entries: Entry[] = store.load(), fb: Feedback[] = loadFeedback(store)): Map<string, Feedback> {
  const latest = new Map<string, Feedback>();
  for (const f of fb) if (f.id) latest.set(f.id, f);
  const out = new Map<string, Feedback>();
  for (const e of entries) {
    const f = latest.get(e.id);
    if (f && f.outcome === "wrong" && e.updated <= f.ts) out.set(e.id, f);
  }
  return out;
}

export function needsCheckMark(store: KbStore, entry: Entry): string {
  return needsCheck(store, [entry]).has(entry.id) ? " [NEEDS CHECK]" : "";
}

export interface DeadEnd {
  query: string;
  count: number;
  note?: string;
  last: string;
}

/** Queries whose latest feedback is `dead_end` (a later `useful` for the same query clears it), most recent first. */
export function deadEnds(store: KbStore, limit = 10, fb: Feedback[] = loadFeedback(store)): DeadEnd[] {
  const byKey = new Map<string, { latest: Feedback; count: number; note?: string }>();
  for (const f of fb) {
    if (!f.query) continue;
    const k = queryKey(f.query);
    const cur = byKey.get(k);
    const count = (cur?.count ?? 0) + (f.outcome === "dead_end" ? 1 : 0);
    byKey.set(k, { latest: f, count, note: f.outcome === "dead_end" && f.note ? f.note : cur?.note });
  }
  return [...byKey.values()]
    .filter((v) => v.latest.outcome === "dead_end")
    .sort((a, b) => (a.latest.ts < b.latest.ts ? 1 : -1))
    .slice(0, limit)
    .map((v) => ({ query: v.latest.query!, count: v.count, ...(v.note ? { note: v.note } : {}), last: v.latest.ts }));
}

export function renderDeadEnds(list: DeadEnd[]): string {
  if (!list.length) return "";
  return `## known dead ends (${list.length})\n${list
    .map((d) => `- "${d.query}"${d.count > 1 ? ` (${d.count}x)` : ""}${d.note ? `: ${d.note}` : ""}`)
    .join("\n")}`;
}

/**
 * Record feedback in the store that holds the entry (repo first, then global); a query-only record goes to the repo
 * KB, or the global one outside a repo. Returns where it went.
 */
export function recordFeedback(
  kb: OpenedKb,
  input: { outcome: Outcome; id?: string; query?: string; note?: string; author?: string },
  scope: "repo" | "global" | "all" = "all",
): { store: KbStore; feedback: Feedback } {
  const stores = storesFor(kb, scope);
  if (!stores.length) throw new Error("no KB in scope (not inside a repo?)");
  const id = input.id?.trim();
  const store = id ? stores.find((s) => s.load().some((e) => e.id === id)) : stores[0];
  if (!store) throw new Error(`no entry "${id}" in ${stores.map((s) => s.scope).join(" or ")} KB`);
  return { store, feedback: addFeedback(store, input) };
}
