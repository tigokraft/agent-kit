#!/usr/bin/env bun
// kb CLI: same store as the MCP server, plus agy-backed bootstrap/refresh/map/extract and global sync.
import { renderGet, renderSearch, renderStale } from "./format.ts";
import { bootstrap, extract, sync, writeMap } from "./ops.ts";
import { TYPES, openKb, putStore, storesFor, type Entry, type EntryType, type KbStore } from "./store.ts";

export const HELP = `kb — AI knowledge base
  kb bootstrap [--force] [--model m] [--concurrency n] [--repo path]   summarize repo files via agy into .kb/
  kb refresh                                                          same, only new/stale files
  kb map                                                              rebuild the repo overview entry
  kb extract <transcript.jsonl> [--force]                             pull lessons/decisions from a Claude session via agy
  echo <body> | kb put --type t --title t [--tags a,b] [--paths x,y] [--scope global]
  kb search <query> | kb get <id...> | kb stale | kb reindex
  kb sync                                                             commit + pull + push ~/.kb/global`;

export const PUT_USAGE =
  "usage: echo <body> | kb put --type <t> --title <t> [--tags a,b] [--paths x,y] [--id id] [--scope global]";

const VALUE_FLAGS = new Set([
  "model", "concurrency", "repo", "type", "title", "tags", "paths", "id", "scope", "author", "limit", "path",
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

export async function run(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  const { cmd, pos, flags } = parseArgs(argv);
  const repo = str(flags.repo);
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      out(HELP);
      return 0;

    case "bootstrap":
    case "refresh":
      await bootstrap({
        repo,
        force: flags.force === true,
        model: str(flags.model),
        concurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
        refresh: cmd === "refresh",
      });
      return 0;

    case "map":
      await writeMap({ repo, model: str(flags.model) });
      return 0;

    case "extract":
      if (!pos[0]) {
        console.error("usage: kb extract <transcript.jsonl>");
        return 1;
      }
      await extract(pos[0], { force: flags.force === true, model: str(flags.model) });
      return 0;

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
      const e = store.put({ type, title, body, tags: list(flags.tags), paths: list(flags.paths), id: str(flags.id), author: str(flags.author) || "cli" });
      out(`saved [${store.scope}] ${e.id}`);
      return 0;
    }

    case "search": {
      const scope = (str(flags.scope) as "repo" | "global" | "all" | undefined) ?? "all";
      const hits = storesFor(openKb(repo), scope).flatMap((store) =>
        store
          .search({
            query: pos.join(" "),
            type: str(flags.type) as EntryType | undefined,
            tags: list(flags.tags),
            path: str(flags.path),
            limit: flags.limit ? Number(flags.limit) : undefined,
          })
          .map((hit) => ({ store, hit })),
      );
      out(renderSearch(hits, { type: false }));
      return 0;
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

    case "stale": {
      const { repo: store } = openKb(repo);
      out(store ? renderStale(store) : "Not inside a repo.");
      return 0;
    }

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
