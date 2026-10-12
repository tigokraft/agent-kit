// Text rendering shared by the MCP tools and the CLI.
import { type Entry, type KbStore, type StaleProblem, type SearchHit } from "./store.ts";

export function staleMark(problems: StaleProblem[]): string {
  return problems.length ? ` [STALE: ${problems.map((p) => `${p.path} (${p.state})`).join(", ")}]` : "";
}

/** `[scope] id · type · title [STALE: ...]` (the CLI omits the type). */
export function headline(store: KbStore, e: Entry, opts: { type?: boolean } = {}): string {
  const parts = [e.id, ...(opts.type === false ? [] : [e.type]), e.title];
  return `[${store.scope}] ${parts.join(" · ")}${staleMark(store.staleOf(e))}`;
}

export function metaLine(e: Entry): string {
  const parts: string[] = [];
  if (e.tags?.length) parts.push(`tags: ${e.tags.join(", ")}`);
  if (e.paths?.length) parts.push(`paths: ${e.paths.join(", ")}`);
  parts.push(`updated: ${e.updated.slice(0, 10)} by ${e.author}`);
  return parts.join(" | ");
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
  const head =
    store.scope === "global"
      ? `# global: ${entries.length} entries`
      : `# repo ${store.name}: ${entries.length} entries${stale.length ? `, ${stale.length} stale` : ""}`;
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
    out.push(`## ${type} (${list.length})\n${list.map((e) => `- ${e.id}: ${e.title}${staleIds.has(e.id) ? " [STALE]" : ""}`).join("\n")}`);
  }
  return out.join("\n\n");
}

export function renderStale(store: KbStore): string {
  const stale = store.stale();
  if (!stale.length) return "No stale entries.";
  return stale
    .map(({ entry, problems }) => `- ${entry.id} · ${entry.type} · ${entry.title} — ${problems.map((p) => `${p.path} (${p.state})`).join(", ")}`)
    .join("\n");
}
