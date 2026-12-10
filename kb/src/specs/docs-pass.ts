// Fan-out spec "docs-pass@1": turn doc files (README, docs/, plans, ADRs, SKILL.md, CLAUDE.md ...) into
// arch/decision/convention/gotcha items linked to the code paths they describe.
import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { type ChunkFile, type Spec, fanoutSchema } from "../workers/fanout.ts";

export const DOCS_ITEM_TYPES = ["arch", "decision", "convention", "gotcha"] as const;
export type DocsItemType = (typeof DOCS_ITEM_TYPES)[number];

export interface DocsItem {
  sourceFile: string;
  type: DocsItemType;
  title: string;
  body: string;
  paths: string[];
  confidence: "extracted" | "inferred";
}

export const DOCS_SPEC_VERSION = "1";

/** Directories (depth <= 2) of the repo from git ls-files, capped; lets the model name real paths. */
export function repoDirs(root: string, cap = 80): string[] {
  const r = spawnSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) return [];
  const dirs = new Set<string>();
  for (const f of r.stdout.split("\n")) {
    const parts = f.split("/");
    if (parts.length < 2) continue;
    dirs.add(parts[0]);
    if (parts.length > 2) dirs.add(posix.join(parts[0], parts[1]));
  }
  const sorted = [...dirs].filter((d) => !/^\.(kb|git|claude)$/.test(d) && d !== "node_modules").sort();
  // shallow dirs first so the cap drops the deepest ones
  sorted.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  return sorted.slice(0, cap);
}

export function docsPassSpec(dirs: string[] = []): Spec {
  return {
    id: "docs-pass",
    version: DOCS_SPEC_VERSION,
    schema: fanoutSchema(
      {
        type: { type: "string", enum: [...DOCS_ITEM_TYPES] },
        title: { type: "string" },
        body: { type: "string" },
        paths: { type: "array", items: { type: "string" } },
        confidence: { type: "string", enum: ["extracted", "inferred"] },
      },
      ["type", "title", "body", "paths", "confidence"],
    ),
    prompt(files: ChunkFile[]): string {
      const head = [
        "You are building a knowledge base for a code repository from its documentation files.",
        "Read each file below and extract the durable statements a future engineer needs, as items:",
        '  { "sourceFile": <the doc path>, "type": "arch" | "decision" | "convention" | "gotcha",',
        '    "title": <one line, specific>, "body": <terse bullets, each starting with "- ">,',
        '    "paths": [repo-relative code paths the statement is about],',
        '    "confidence": "extracted" | "inferred" }',
        "Types: arch = how the system is structured / how parts interact; decision = a choice and its reason (and rejected options);",
        "convention = a rule to follow when working here; gotcha = a trap, limit or non-obvious behaviour.",
        'confidence "extracted" = stated in the doc; "inferred" = you concluded it from the doc.',
        "Rules: one concept per item; no marketing, no setup tutorials, no restating obvious things; skip files with nothing durable.",
        'In "paths" put only real files or directories of this repo that the statement is about (use the directory list below); if unsure, leave it empty rather than inventing paths.',
        "Do not include the doc file itself in paths.",
      ];
      if (dirs.length) head.push("", "Repo directories:", ...dirs.map((d) => `- ${d}/`));
      const docs = files.map((f) => `=== FILE: ${f.path} (${f.lines} lines) ===\n${f.content}`);
      return [...head, "", ...docs].join("\n");
    },
  };
}
