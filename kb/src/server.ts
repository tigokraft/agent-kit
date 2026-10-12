#!/usr/bin/env bun
// MCP stdio server "kb": kb_map, kb_search, kb_get, kb_put, kb_delete, kb_stale.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { renderGet, renderMap, renderSearch, renderStale } from "./format.ts";
import { TYPES, openKb, putStore, storesFor, type Entry, type KbStore } from "./store.ts";

export const INSTRUCTIONS = `Shared knowledge base for this repo (committed in .kb/) and for all repos (global).
It exists to save tokens: other agents already wrote down what they learned.
- Starting work in a repo: call kb_map once.
- Before reading or grepping source files: kb_search (use path= for a file/dir). Only open files the KB doesn't answer.
- Entries marked STALE: their linked file changed. Verify against the file, then kb_put the corrected entry.
- After learning anything non-obvious (a fix that took effort, a trap, a decision and its reason, a convention), kb_put it. Repo-specific → scope repo; applies across projects → scope global.
- Writing style: terse bullets, one concept per entry, link paths when it is about specific files. Prefer updating an existing entry (same id) over creating a near-duplicate.`;

const type = z.enum(TYPES);
const scopeAll = z.enum(["repo", "global", "all"]).optional().describe("Default all.");
const repo = z
  .string()
  .optional()
  .describe("Absolute path inside the repo. Only needed if the server picked the wrong repo.");

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ content: [{ type: "text" as const, text: `error: ${(e as Error).message}` }], isError: true });

export function createServer(): McpServer {
  const server = new McpServer({ name: "kb", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "kb_map",
    {
      description:
        "Repo overview + compact index of every KB entry (id · title, stale marks). Call once when starting work in a repo, before reading files.",
      inputSchema: { scope: scopeAll, repo },
    },
    async ({ scope, repo: r }) => {
      try {
        const stores = storesFor(openKb(r), scope);
        return text(stores.map(renderMap).join("\n\n") || "No KB found.");
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "kb_search",
    {
      description:
        "Search the KB before reading files. Full-text (keywords, any order) plus filters. path= finds entries about a file or anything under a directory. Returns ids + snippets; use kb_get for full bodies.",
      inputSchema: {
        query: z.string().optional(),
        type: type.optional(),
        tags: z.array(z.string()).optional().describe("All must match."),
        path: z.string().optional().describe("Repo-relative file or directory."),
        limit: z.number().int().min(1).max(50).optional().describe("Default 10."),
        scope: scopeAll,
        repo,
      },
    },
    async ({ query, type: t, tags, path, limit, scope, repo: r }) => {
      try {
        // limit applies per scope: repo hits first, then global hits
        const hits = storesFor(openKb(r), scope).flatMap((store) =>
          store.search({ query, type: t, tags, path, limit }).map((hit) => ({ store, hit })),
        );
        return text(renderSearch(hits));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "kb_get",
    {
      description: "Full KB entries by id (front matter + body + stale info).",
      inputSchema: { ids: z.array(z.string()).min(1), scope: scopeAll, repo },
    },
    async ({ ids, scope, repo: r }) => {
      try {
        const stores = storesFor(openKb(r), scope);
        const found: { store: KbStore; entry: Entry }[] = [];
        const missing: string[] = [];
        for (const id of ids) {
          let hit = false;
          for (const store of stores) {
            const g = store.get([id]);
            if (g.found.length) {
              found.push({ store, entry: g.found[0] });
              hit = true;
              break;
            }
          }
          if (!hit) missing.push(id);
        }
        return text(renderGet(found, missing));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "kb_put",
    {
      description:
        "Create or update a KB entry (same id = update; id defaults to <type>-<slug(title)>, or file-<path> for a single-path file entry). Types: map (repo overview, one per repo), file (what a file does), arch, decision (choice + why + rejected options), convention, lesson (what failed, why, what works), gotcha, note (handoff to other agents), todo. Body: terse bullets.",
      inputSchema: {
        type,
        title: z.string().describe("One line. For file entries: '<path> — <role>'."),
        body: z.string(),
        tags: z.array(z.string()).optional(),
        paths: z.array(z.string()).optional().describe("Repo-relative files/dirs this is about; enables stale detection."),
        id: z.string().optional().describe("Existing id to update."),
        author: z.string().optional().describe("Who is writing, e.g. claude, coder, agy."),
        scope: z.enum(["repo", "global"]).optional().describe("Default repo (global when not in a repo)."),
        repo,
      },
    },
    async ({ scope, repo: r, ...input }) => {
      try {
        const store = putStore(openKb(r), scope);
        const e = store.put(input);
        return text(`saved [${store.scope}] ${e.id}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "kb_delete",
    {
      description: "Delete KB entries by id (entries that describe something that no longer exists).",
      inputSchema: { ids: z.array(z.string()).min(1), scope: scopeAll, repo },
    },
    async ({ ids, scope, repo: r }) => {
      try {
        const lines: string[] = [];
        let left = [...ids];
        for (const store of storesFor(openKb(r), scope)) {
          const res = store.delete(left);
          for (const id of res.deleted) lines.push(`deleted [${store.scope}] ${id}`);
          left = res.missing;
        }
        for (const id of left) lines.push(`not found: ${id}`);
        return text(lines.join("\n"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "kb_stale",
    {
      description: "List repo entries whose linked files changed or disappeared since they were written.",
      inputSchema: { repo },
    },
    async ({ repo: r }) => {
      try {
        const { repo: store } = openKb(r);
        return text(store ? renderStale(store) : "Not inside a repo.");
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

if (import.meta.main) {
  await createServer().connect(new StdioServerTransport());
}
