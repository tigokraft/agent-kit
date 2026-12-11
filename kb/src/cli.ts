#!/usr/bin/env bun
// kb CLI: same store as the MCP server, plus provider-backed bootstrap/refresh/map/extract and global sync.
import {
  renderCallers,
  renderCallees,
  renderCodeStats,
  renderDef,
  renderGet,
  renderImporters,
  renderImports,
  renderOutline,
  renderSearchWithCode,
  renderSection,
  renderStale,
} from "./format.ts";
import { runHarvest } from "./code/comments.ts";
import { renderDocsReport, runDocs } from "./docs.ts";
import { bootstrap, extract, parseProviders, sync, writeMap } from "./ops.ts";
import type { Effort } from "./workers/types.ts";
import { OUTCOMES, isOutcome, recordFeedback } from "./feedback.ts";
import { TYPES, openKb, putStore, storesFor, type Entry, type EntryType, type KbStore, type PutInput } from "./store.ts";

export const HELP = `kb — AI knowledge base
  kb bootstrap [--force] [--providers a,b] [--model m] [--effort e] [--concurrency n] [--repo path]
                                                                      summarize repo files (fan-out; provider: --providers, worker config, else first installed CLI) into .kb/
  kb refresh                                                          same, only new/stale files (refreshes the code index first)
  kb map                                                              rebuild the repo overview entry
  kb extract <transcript.jsonl> [--force] [--providers a,b]           pull lessons/decisions from a Claude session
  echo <body> | kb put --type t --title t [--tags a,b] [--paths x,y] [--scope global]
  kb search <query> | kb get <id...> | kb stale | kb reindex
  kb feedback <useful|wrong|dead_end> [id] [--query q] [--note n]    mark an entry wrong (NEEDS CHECK) or a query a dead end (listed in kb map)
  kb outline <path> [--budget n] [--repo path]                        file defs + KB note (file:line)
  kb def <name> [--budget n] [--repo path]                            symbol definitions + file KB notes
  kb callers <name> [--depth n] [--budget n] [--repo path]            callers + text-only mentions cross-check
  kb callees <name> [--budget n] [--repo path]                        callees inside a function/method
  kb importers <path> [--budget n] [--repo path]                      files importing path
  kb imports <path> [--budget n] [--repo path]                        imports of path
  kb section <heading> [--budget n] [--repo path]                     markdown section matching heading
  kb code-stats [--repo path]                                         refresh code index and print stats
  kb harvest [--dry-run] [--repo path]                                WHY/NOTE/HACK/FIXME/SAFETY/INVARIANT comments -> entries (no LLM)
  kb docs [--providers a,b] [--model m] [--force] [--repo path]       docs (README, docs/, plans, ADRs, SKILL.md, CLAUDE.md...) -> entries via fan-out
  kb sync                                                             commit + pull + push ~/.kb/global`;

export const PUT_USAGE =
  "usage: echo <body> | kb put --type <t> --title <t> [--tags a,b] [--paths x,y] [--id id] [--scope global] [--source s] [--confidence c] [--verified YYYY-MM-DD]";

const VALUE_FLAGS = new Set([
  "model", "effort", "providers", "concurrency", "repo", "type", "title", "tags", "paths", "id", "scope", "author", "source", "confidence", "verified", "limit", "path", "depth", "budget", "query", "note",
]);

export interface Parsed {
  cmd?: string;
  pos: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(argv: string[]): Parsed {
  const [cmd, ...rest] = argv;
  const flags: Record<string, string | true> = {};
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--") && a.length > 2) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      if (v !== undefined) flags[k] = v;
      else if (VALUE_FLAGS.has(k)) flags[k] = rest[++i] ?? "";
      else flags[k] = true;
    } else pos.push(a);
  }
  return { cmd, pos, flags };
}

const list = (v: string | true | undefined): string[] | undefined =>
  typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

async function readStdin(): Promise<string> {
  return process.stdin.isTTY ? "" : await Bun.stdin.text();
}

async function withRepo(
  repo: string | undefined,
  out: (s: string) => void,
  fn: (store: KbStore) => Promise<string> | string,
): Promise<number> {
  const kb = openKb(repo);
  try {
    out(kb.repo ? await fn(kb.repo) : "Not inside a repo.");
    return 0;
  } finally {
    kb.repo?.close();
    kb.global.close();
  }
}

function parseOptionalInt(raw: string | true | undefined, flag: string, min: number): number | undefined | null {
  if (raw === undefined) return undefined;
  if (raw === true || !raw.trim()) {
    console.error(`kb: --${flag} requires a number`);
    return null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
    console.error(`kb: --${flag} must be an integer >= ${min}`);
    return null;
  }
  return n;
}

export async function run(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  const { cmd, pos, flags } = parseArgs(argv);
  const repo = str(flags.repo);
  const budget = parseOptionalInt(flags.budget, "budget", 1);
  if (budget === null) return 1;
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      out(HELP);
      return 0;

    case "bootstrap":
    case "refresh":
      const r = await bootstrap({
        repo,
        force: flags.force === true,
        model: str(flags.model),
        effort: str(flags.effort) as Effort | undefined,
        providers: parseProviders(str(flags.providers)),
        concurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
        refresh: cmd === "refresh",
      });
      if (r.aborted) {
        console.error(`kb ${cmd} aborted: ${r.aborted}${r.runDir ? `\nrun dir: ${r.runDir}` : ""}`);
        return 1;
      }
      return 0;

    case "map":
      await writeMap({ repo, model: str(flags.model) });
      return 0;

    case "extract":
      if (!pos[0]) {
        console.error("usage: kb extract <transcript.jsonl>");
        return 1;
      }
      await extract(pos[0], {
        force: flags.force === true,
        model: str(flags.model),
        effort: str(flags.effort) as Effort | undefined,
        providers: parseProviders(str(flags.providers)),
      });
      return 0;

    case "harvest": {
      const kb = openKb(repo);
      try {
        if (!kb.repo) {
          out("Not inside a repo.");
          return 1;
        }
        const dry = flags["dry-run"] === true;
        const r = runHarvest(kb.repo, { dryRun: dry });
        if (dry) {
          for (const e of r.entries) out(`[${e.type}] ${e.id}  ${e.title}\n    ${e.paths[0]}  ${e.body.split("\n").pop()}`);
          out(`dry run: ${r.entries.length} comments, ${r.written} would be written, ${r.deleted.length} would be deleted`);
        } else out(`harvest: ${r.entries.length} comments, ${r.written} written, ${r.unchanged} unchanged, ${r.deleted.length} deleted`);
        return 0;
      } finally {
        kb.repo?.close();
        kb.global.close();
      }
    }

    case "docs": {
      const kb = openKb(repo);
      try {
        if (!kb.repo) {
          out("Not inside a repo.");
          return 1;
        }
        const r = await runDocs(kb.repo, { providers: parseProviders(str(flags.providers)), model: str(flags.model), force: flags.force === true });
        out(renderDocsReport(r));
        return r.aborted ? 1 : 0;
      } finally {
        kb.repo?.close();
        kb.global.close();
      }
    }

    case "put": {
      if (flags.help === true) {
        out(PUT_USAGE);
        return 0;
      }
      const type = str(flags.type) as EntryType | undefined;
      const title = str(flags.title);
      if (!type || !title || !TYPES.includes(type)) {
        console.error(PUT_USAGE);
        return 1;
      }
      const body = (await readStdin()).replace(/\s+$/, "");
      if (!body) {
        console.error(PUT_USAGE);
        return 1;
      }
      const scope = str(flags.scope) as "repo" | "global" | undefined;
      const store = putStore(openKb(repo), scope);
      const e = store.put({ type, title, body, tags: list(flags.tags), paths: list(flags.paths), id: str(flags.id), author: str(flags.author) || "cli", source: str(flags.source) as PutInput["source"], confidence: str(flags.confidence) as PutInput["confidence"], verified: str(flags.verified) });
      out(`saved [${store.scope}] ${e.id}`);
      return 0;
    }

    case "search": {
      const scope = (str(flags.scope) as "repo" | "global" | "all" | undefined) ?? "all";
      const kb = openKb(repo);
      try {
        const stores = storesFor(kb, scope);
        const query = pos.join(" ");
        const pathFilter = str(flags.path);
        const hits = stores.flatMap((store) =>
          store
            .search({
              query,
              type: str(flags.type) as EntryType | undefined,
              tags: list(flags.tags),
              path: pathFilter,
              limit: flags.limit ? Number(flags.limit) : undefined,
            })
            .map((hit) => ({ store, hit })),
        );
        const repoStore = scope === "global" ? null : kb.repo;
        out(await renderSearchWithCode(stores, repoStore, hits, query, { type: false, path: pathFilter }));
        return 0;
      } finally {
        kb.repo?.close();
        kb.global.close();
      }
    }

    case "get": {
      if (!pos.length) {
        console.error("usage: kb get <id...>");
        return 1;
      }
      const stores = storesFor(openKb(repo), "all");
      const found: { store: KbStore; entry: Entry }[] = [];
      const missing: string[] = [];
      for (const id of pos) {
        const hit = stores.map((store) => ({ store, r: store.get([id]) })).find((x) => x.r.found.length);
        if (hit) found.push({ store: hit.store, entry: hit.r.found[0] });
        else missing.push(id);
      }
      out(renderGet(found, missing));
      return missing.length ? 1 : 0;
    }

    case "feedback": {
      const outcome = pos[0];
      if (!isOutcome(outcome)) {
        console.error(`usage: kb feedback <${OUTCOMES.join("|")}> [id] [--query q] [--note n] [--scope repo|global]`);
        return 1;
      }
      const kb = openKb(repo);
      try {
        const scope = (str(flags.scope) as "repo" | "global" | "all" | undefined) ?? "all";
        const { store, feedback } = recordFeedback(kb, { outcome, id: pos[1], query: str(flags.query), note: str(flags.note), author: str(flags.author) || "cli" }, scope);
        out(`recorded [${store.scope}] ${feedback.outcome}${feedback.id ? ` ${feedback.id}` : ""}${feedback.query ? ` "${feedback.query}"` : ""}`);
        return 0;
      } catch (e) {
        console.error((e as Error).message);
        return 1;
      } finally {
        kb.repo?.close();
        kb.global.close();
      }
    }

    case "stale": {
      const { repo: store } = openKb(repo);
      out(store ? renderStale(store) : "Not inside a repo.");
      return 0;
    }

    case "outline":
      if (!pos[0]) {
        console.error("usage: kb outline <path> [--budget n] [--repo path]");
        return 1;
      }
      return withRepo(repo, out, (store) => renderOutline(store, pos[0], budget));

    case "def":
      if (!pos[0]) {
        console.error("usage: kb def <name> [--budget n] [--repo path]");
        return 1;
      }
      return withRepo(repo, out, (store) => renderDef(store, pos[0], budget));

    case "callers": {
      if (!pos[0]) {
        console.error("usage: kb callers <name> [--depth n] [--budget n] [--repo path]");
        return 1;
      }
      const depth = parseOptionalInt(flags.depth, "depth", 1);
      if (depth === null) return 1;
      const clampedDepth = Math.min(3, Math.max(1, depth ?? 1));
      return withRepo(repo, out, (store) => renderCallers(store, pos[0], clampedDepth, budget));
    }

    case "callees":
      if (!pos[0]) {
        console.error("usage: kb callees <name> [--budget n] [--repo path]");
        return 1;
      }
      return withRepo(repo, out, (store) => renderCallees(store, pos[0], budget));

    case "importers":
      if (!pos[0]) {
        console.error("usage: kb importers <path> [--budget n] [--repo path]");
        return 1;
      }
      return withRepo(repo, out, (store) => renderImporters(store, pos[0], budget));

    case "imports":
      if (!pos[0]) {
        console.error("usage: kb imports <path> [--budget n] [--repo path]");
        return 1;
      }
      return withRepo(repo, out, (store) => renderImports(store, pos[0], budget));

    case "section":
      if (!pos.length) {
        console.error("usage: kb section <heading> [--budget n] [--repo path]");
        return 1;
      }
      return withRepo(repo, out, (store) => renderSection(store, pos.join(" "), budget));

    case "code-stats":
      return withRepo(repo, out, (store) => renderCodeStats(store));

    case "reindex": {
      const kb = openKb(repo);
      for (const store of storesFor(kb, "all")) {
        const n = store.load().length;
        store.index(true);
        out(`reindexed [${store.scope}] ${n} entries`);
        store.close();
      }
      return 0;
    }

    case "sync":
      sync();
      return 0;

    default:
      console.error(`kb: unknown command "${cmd}"\n${HELP}`);
      return 1;
  }
}

if (import.meta.main) {
  try {
    process.exit(await run(process.argv.slice(2)));
  } catch (e) {
    console.error(`kb: ${(e as Error).message}`);
    process.exit(1);
  }
}
