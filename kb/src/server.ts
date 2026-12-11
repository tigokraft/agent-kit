#!/usr/bin/env bun
// MCP stdio server "kb": KB note tools + deterministic code index query tools.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  renderCallers,
  renderCallees,
  renderDef,
  renderGet,
  renderImporters,
  renderImports,
  renderMap,
  renderOutline,
  renderSearchWithCode,
  renderSection,
  renderStale,
} from "./format.ts";
import { OUTCOMES, recordFeedback } from "./feedback.ts";
import { CONFIDENCES, SOURCES, TYPES, openKb, putStore, storesFor, type Entry, type KbStore } from "./store.ts";

export const INSTRUCTIONS = `Shared knowledge base for this repo (committed in .kb/) and for all repos (global).
It exists to save tokens: other agents already wrote down what they learned.
- Starting work in a repo: call kb_map once.
- Before reading or grepping source files: kb_search (use path= for a file/dir). Only open files the KB doesn't answer.
- Before reading a source file: call kb_outline (or kb_def / kb_callers for a symbol), then read only the line ranges needed. When writing a brief for another agent or subagent, copy this rule into it.
- Entries marked STALE: their linked file changed. Verify against the file, then kb_put the corrected entry.
- When a KB answer was wrong or a search went nowhere, call kb_feedback (wrong needs the entry id; dead_end takes the query). Entries marked NEEDS CHECK and known dead ends show up in kb_map.
- After learning anything non-obvious (a fix that took effort, a trap, a decision and its reason, a convention), kb_put it. Repo-specific → scope repo; applies across projects → scope global.
- Writing style: terse bullets, one concept per entry, link paths when it is about specific files. Prefer updating an existing entry (same id) over creating a near-duplicate.`;

const type = z.enum(TYPES);
const scopeAll = z.enum(["repo", "global", "all"]).optional().describe("Default all.");
const repo = z
  .string()
  .optional()
  .describe("Absolute path inside the repo. Only needed if the server picked the wrong repo.");
const budget = z.number().int().min(200).max(20000).optional().describe("Token budget (200..20000, default 2000).");

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ content: [{ type: "text" as const, text: `error: ${(e as Error).message}` }], isError: true });

async function withRepoStore(repoPath: string | undefined, fn: (store: KbStore) => Promise<string> | string) {
  let kb: ReturnType<typeof openKb> | undefined;
  try {
    kb = openKb(repoPath);
    return text(kb.repo ? await fn(kb.repo) : "Not inside a repo.");
  } catch (e) {
    return fail(e);
  } finally {
    kb?.repo?.close();
    kb?.global.close();
  }
}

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
      let kb: ReturnType<typeof openKb> | undefined;
      try {
        kb = openKb(r);
        // limit applies per scope: repo hits first, then global hits
        const stores = storesFor(kb, scope);
        const hits = stores.flatMap((store) =>
          store.search({ query, type: t, tags, path, limit }).map((hit) => ({ store, hit })),
        );
        const repoStore = scope === "global" ? null : kb.repo;
        return text(await renderSearchWithCode(stores, repoStore, hits, query, { path }));
      } catch (e) {
        return fail(e);
      } finally {
        kb?.repo?.close();
        kb?.global.close();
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
        source: z.enum(SOURCES).optional().describe("Provenance: where the entry came from."),
        confidence: z.enum(CONFIDENCES).optional().describe("extracted (read from code/docs), inferred, or ambiguous."),
        verified: z.string().optional().describe("ISO date (YYYY-MM-DD) when a human/agent last verified the entry."),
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
    async ({ repo: r }) => withRepoStore(r, (store) => renderStale(store)),
  );

  server.registerTool(
    "kb_feedback",
    {
      description:
        "Tell the KB whether an entry or a search helped. wrong (needs id): the entry is flagged NEEDS CHECK in kb_map/kb_search until someone updates it. dead_end (id or query): the query is listed under known dead ends in kb_map so nobody repeats it. useful: clears a flag/dead end. Cheap, call it when a KB answer saved you a read or sent you the wrong way.",
      inputSchema: {
        outcome: z.enum(OUTCOMES),
        id: z.string().optional().describe("Entry id the outcome is about."),
        query: z.string().optional().describe("The search or question the outcome is about."),
        note: z.string().optional().describe("One line: what was wrong, or why it was a dead end."),
        author: z.string().optional().describe("Your name/role. Default agent."),
        scope: scopeAll,
        repo,
      },
    },
    async ({ outcome, id, query, note, author, scope, repo: r }) => {
      let kb: ReturnType<typeof openKb> | undefined;
      try {
        kb = openKb(r);
        const { store, feedback } = recordFeedback(kb, { outcome, id, query, note, author }, scope);
        return text(`recorded [${store.scope}] ${feedback.outcome}${feedback.id ? ` ${feedback.id}` : ""}${feedback.query ? ` "${feedback.query}"` : ""}`);
      } catch (e) {
        return fail(e);
      } finally {
        kb?.repo?.close();
        kb?.global.close();
      }
    },
  );

  server.registerTool(
    "kb_outline",
    {
      description:
        "File outline (defs with line ranges and signatures + the file's KB note) as file:line text within a token budget (default 2000). Use this before reading whole files so you only read the line ranges needed.",
      inputSchema: {
        path: z.string().describe("Repo-relative file path."),
        budget,
        repo,
      },
    },
    async ({ path, budget: b, repo: r }) => withRepoStore(r, (store) => renderOutline(store, path, b)),
  );

  server.registerTool(
    "kb_def",
    {
      description:
        "Find symbol definitions as file:line ranges, signatures, and file KB notes within a token budget (default 2000). Use this instead of reading whole files or grepping to locate a definition.",
      inputSchema: {
        name: z.string().describe("Symbol name."),
        budget,
        repo,
      },
    },
    async ({ name, budget: b, repo: r }) => withRepoStore(r, (store) => renderDef(store, name, b)),
  );

  server.registerTool(
    "kb_callers",
    {
      description:
        "Find callers of a symbol as file:line sites with enclosing def, confidence, and a text-only mentions cross-check within a token budget (default 2000). Use this instead of grepping for symbol references.",
      inputSchema: {
        name: z.string().describe("Symbol name."),
        depth: z.number().int().min(1).max(3).optional().describe("Call depth 1..3 (default 1)."),
        budget,
        repo,
      },
    },
    async ({ name, depth, budget: b, repo: r }) => withRepoStore(r, (store) => renderCallers(store, name, depth ?? 1, b)),
  );

  server.registerTool(
    "kb_callees",
    {
      description:
        "Find symbols called inside a function or method as file:line sites with confidence within a token budget (default 2000). Use this instead of reading whole function bodies.",
      inputSchema: {
        name: z.string().describe("Enclosing function or method name."),
        budget,
        repo,
      },
    },
    async ({ name, budget: b, repo: r }) => withRepoStore(r, (store) => renderCallees(store, name, b)),
  );

  server.registerTool(
    "kb_importers",
    {
      description:
        "Find files importing a repo-relative path as file:line edges within a token budget (default 2000). Use this instead of grepping for imports.",
      inputSchema: {
        path: z.string().describe("Repo-relative target file path."),
        budget,
        repo,
      },
    },
    async ({ path, budget: b, repo: r }) => withRepoStore(r, (store) => renderImporters(store, path, b)),
  );

  server.registerTool(
    "kb_imports",
    {
      description:
        "List imports of a repo-relative file as file:line edges within a token budget (default 2000). Use this instead of reading whole files to inspect dependencies.",
      inputSchema: {
        path: z.string().describe("Repo-relative source file path."),
        budget,
        repo,
      },
    },
    async ({ path, budget: b, repo: r }) => withRepoStore(r, (store) => renderImports(store, path, b)),
  );

  server.registerTool(
    "kb_section",
    {
      description:
        "Extract markdown sections matching a heading as file:line text within a token budget (default 2000). Use this instead of reading whole markdown files or grepping docs.",
      inputSchema: {
        heading: z.string().describe("Markdown heading text (exact case-insensitive, or substring)."),
        budget,
        repo,
      },
    },
    async ({ heading, budget: b, repo: r }) => withRepoStore(r, (store) => renderSection(store, heading, b)),
  );

  return server;
}

if (import.meta.main) {
  await createServer().connect(new StdioServerTransport());
}
