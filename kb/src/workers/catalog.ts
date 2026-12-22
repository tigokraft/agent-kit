import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kbHome } from "../store.ts";
import type { Effort } from "./types.ts";

export type CostTier = "cheap" | "medium" | "expensive";

export const TASK_KINDS = [
  "extract",
  "summarize",
  "code",
  "test",
  "review",
  "docs",
  "chore",
  "debug",
  "merge",
] as const;

export type TaskKind = (typeof TASK_KINDS)[number];

export interface CatalogEntry {
  id: string;
  provider: string;
  model: string;
  effort?: Effort;
  cost: CostTier;
  kinds: string[];
  priority: number;
  strengths: string;
  avoid?: string;
  maxTimeoutS?: number;
  concurrency: number;
}

const VALID_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);
const VALID_COSTS: ReadonlySet<string> = new Set(["cheap", "medium", "expensive"]);

/** Default worker catalog seeded into KB_HOME/workers/catalog.json when missing. */
export const SEED_CATALOG: readonly CatalogEntry[] = [
  {
    id: "agy:gemini-4-hydrogen-low",
    provider: "agy",
    model: "gemini-4-hydrogen-low",
    effort: "low",
    cost: "cheap",
    kinds: ["chore", "summarize", "docs"],
    priority: 7,
    strengths: "Mechanical chores, renames, and simple summaries on Antigravity subscription",
    avoid: "Judgment calls, cross-file refactors, or running shell commands",
    maxTimeoutS: 600,
    concurrency: 4,
  },
  {
    id: "agy:gemini-4-hydrogen-medium",
    provider: "agy",
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
    cost: "cheap",
    kinds: ["extract", "summarize", "code", "test", "review", "docs", "chore"],
    priority: 9,
    strengths: "Default agy model: well-specified slices, KB extraction, tests from spec, routine reviews",
    avoid: "Running shell commands/tests or complex cross-file judgment refactors",
    maxTimeoutS: 900,
    concurrency: 3,
  },
  {
    id: "agy:gemini-4-hydrogen-high",
    provider: "agy",
    model: "gemini-4-hydrogen-high",
    effort: "high",
    cost: "cheap",
    kinds: ["code", "review", "test", "docs", "debug"],
    priority: 8,
    strengths: "Judgment tasks: cross-file refactors, safety logic, verification, tricky reviews, or retry after medium failed",
    avoid: "Running shell commands or trivial chores",
    maxTimeoutS: 900,
    concurrency: 2,
  },
  {
    id: "agy:gemini-4-hydrogen-xhigh",
    provider: "agy",
    model: "gemini-4-hydrogen-xhigh",
    effort: "xhigh",
    cost: "cheap",
    kinds: ["code", "review", "debug"],
    priority: 4,
    strengths: "Rare escalation for very hard single-shot edits or reviews",
    avoid: "Routine work; prefer medium or high first",
    maxTimeoutS: 1200,
    concurrency: 1,
  },
  {
    id: "agy:gemini-4-neon-medium",
    provider: "agy",
    model: "gemini-4-neon-medium",
    effort: "medium",
    cost: "cheap",
    kinds: ["code", "review", "extract"],
    priority: 3,
    strengths: "Alternative model family when hydrogen is not enough",
    avoid: "Routine work; use only when hydrogen is insufficient",
    maxTimeoutS: 900,
    concurrency: 2,
  },
  {
    id: "agy:gemini-4-neon-high",
    provider: "agy",
    model: "gemini-4-neon-high",
    effort: "high",
    cost: "cheap",
    kinds: ["code", "review", "debug"],
    priority: 2,
    strengths: "Heavy alternative model family when hydrogen high is not enough",
    avoid: "Routine work; use only when hydrogen is insufficient",
    maxTimeoutS: 900,
    concurrency: 1,
  },
  {
    id: "claude:haiku",
    provider: "claude",
    model: "haiku",
    effort: "low",
    cost: "expensive",
    kinds: ["chore", "extract", "summarize", "docs"],
    priority: 6,
    strengths: "Fast chores and extraction with allowlisted shell access",
    avoid: "Hard debugging or work agy can edit cheaply",
    maxTimeoutS: 600,
    concurrency: 3,
  },
  {
    id: "claude:sonnet",
    provider: "claude",
    model: "claude-sonnet-5-6",
    effort: "high",
    cost: "expensive",
    kinds: ["code", "test", "debug", "merge", "review"],
    priority: 9,
    strengths: "Iteration against failing tests, merges, debugging, and allowlisted shell execution",
    avoid: "Well-specified edits or chores that agy handles cheaply",
    maxTimeoutS: 900,
    concurrency: 2,
  },
  {
    id: "claude:opus",
    provider: "claude",
    model: "claude-opus-5-6",
    effort: "xhigh",
    cost: "expensive",
    kinds: ["code", "debug", "review", "merge"],
    priority: 4,
    strengths: "Rare escalation for the hardest debugging, architecture, or merge conflicts",
    avoid: "Routine tasks; high Claude token cost",
    maxTimeoutS: 1200,
    concurrency: 1,
  },
  {
    id: "copilot:default",
    provider: "copilot",
    model: "default",
    cost: "medium",
    kinds: ["code", "review", "extract", "chore"],
    priority: 5,
    strengths: "GitHub Copilot CLI fallback when detected",
    concurrency: 2,
  },
  {
    id: "gemini:default",
    provider: "gemini",
    model: "default",
    cost: "medium",
    kinds: ["code", "review", "extract", "summarize", "docs", "chore"],
    priority: 5,
    strengths: "Gemini CLI as a standalone provider when detected (edits via auto_edit, no shell)",
    avoid: "Running shell commands/tests",
    concurrency: 2,
  },
  {
    id: "codex:default",
    provider: "codex",
    model: "default",
    cost: "medium",
    kinds: ["code", "test", "debug", "review"],
    priority: 5,
    strengths: "OpenAI Codex CLI fallback when detected",
    concurrency: 2,
  },
  {
    id: "opencode:default",
    provider: "opencode",
    model: "default",
    cost: "medium",
    kinds: ["code", "review", "extract", "chore"],
    priority: 5,
    strengths: "OpenCode CLI fallback when detected",
    concurrency: 2,
  },
];

export function catalogPath(): string {
  return join(kbHome(), "workers", "catalog.json");
}

function cloneEntries(entries: readonly CatalogEntry[]): CatalogEntry[] {
  return entries.map((e) => ({ ...e, kinds: [...e.kinds] }));
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

type ValidationResult =
  | { ok: true; disabled: true; id: string }
  | { ok: true; disabled: false; entry: CatalogEntry }
  | { ok: false; reason: string };

function validateEntry(raw: unknown): ValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "entry must be an object" };
  }
  const o = raw as Record<string, unknown>;
  if (!isNonEmptyString(o.id)) return { ok: false, reason: "missing or invalid id" };

  if (o.disabled === true) {
    return { ok: true, disabled: true, id: o.id };
  }
  if (o.disabled !== undefined && typeof o.disabled !== "boolean") {
    return { ok: false, reason: `entry ${o.id}: disabled must be boolean` };
  }

  if (!isNonEmptyString(o.provider)) return { ok: false, reason: `entry ${o.id}: missing or invalid provider` };
  if (!isNonEmptyString(o.model)) return { ok: false, reason: `entry ${o.id}: missing or invalid model` };
  if (o.effort !== undefined && (typeof o.effort !== "string" || !VALID_EFFORTS.has(o.effort))) {
    return { ok: false, reason: `entry ${o.id}: invalid effort` };
  }
  if (typeof o.cost !== "string" || !VALID_COSTS.has(o.cost)) {
    return { ok: false, reason: `entry ${o.id}: invalid cost` };
  }
  if (!Array.isArray(o.kinds) || o.kinds.length === 0 || !o.kinds.every(isNonEmptyString)) {
    return { ok: false, reason: `entry ${o.id}: kinds must be a non-empty string array` };
  }
  if (typeof o.priority !== "number" || !Number.isFinite(o.priority) || o.priority < 1 || o.priority > 10) {
    return { ok: false, reason: `entry ${o.id}: priority must be a number from 1 to 10` };
  }
  if (!isNonEmptyString(o.strengths)) {
    return { ok: false, reason: `entry ${o.id}: missing or invalid strengths` };
  }
  if (o.avoid !== undefined && typeof o.avoid !== "string") {
    return { ok: false, reason: `entry ${o.id}: avoid must be a string` };
  }
  if (o.maxTimeoutS !== undefined && (typeof o.maxTimeoutS !== "number" || !Number.isFinite(o.maxTimeoutS) || o.maxTimeoutS <= 0)) {
    return { ok: false, reason: `entry ${o.id}: maxTimeoutS must be a positive number` };
  }
  if (typeof o.concurrency !== "number" || !Number.isFinite(o.concurrency) || o.concurrency < 1) {
    return { ok: false, reason: `entry ${o.id}: concurrency must be >= 1` };
  }

  const entry: CatalogEntry = {
    id: o.id,
    provider: o.provider,
    model: o.model,
    ...(o.effort !== undefined ? { effort: o.effort as Effort } : {}),
    cost: o.cost as CostTier,
    kinds: [...o.kinds],
    priority: o.priority,
    strengths: o.strengths,
    ...(o.avoid !== undefined ? { avoid: o.avoid } : {}),
    ...(o.maxTimeoutS !== undefined ? { maxTimeoutS: o.maxTimeoutS } : {}),
    concurrency: o.concurrency,
  };
  return { ok: true, disabled: false, entry };
}

function readRawList(filePath: string, warnings: string[]): unknown[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (e) {
    warnings.push(`${filePath}: invalid JSON (${(e as Error).message})`);
    return null;
  }
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray((raw as { entries?: unknown }).entries)) {
    return (raw as { entries: unknown[] }).entries;
  }
  warnings.push(`${filePath}: expected a JSON array of catalog entries`);
  return null;
}

export interface LoadedCatalog {
  entries: CatalogEntry[];
  warnings: string[];
}

/**
 * Load the worker catalog from KB_HOME/workers/catalog.json (seeding it if missing)
 * and merge an optional repo override from <repoRoot>/.kb/workers.json.
 */
export function loadCatalog(repoRoot?: string): LoadedCatalog {
  const warnings: string[] = [];
  const globalFile = catalogPath();
  let entries: CatalogEntry[];
  /** Providers the existing catalog file mentions at all (enabled or disabled): never backfilled from the seed. */
  let mentioned: Set<string> | null = null;

  if (!existsSync(globalFile)) {
    mkdirSync(dirname(globalFile), { recursive: true });
    writeFileSync(globalFile, JSON.stringify(SEED_CATALOG, null, 2) + "\n");
    entries = cloneEntries(SEED_CATALOG);
  } else {
    const rawList = readRawList(globalFile, warnings);
    if (!rawList) {
      entries = cloneEntries(SEED_CATALOG);
    } else {
      entries = [];
      mentioned = new Set();
      for (let i = 0; i < rawList.length; i++) {
        const rawId = (rawList[i] as { id?: unknown } | null)?.id;
        const rawProvider = (rawList[i] as { provider?: unknown } | null)?.provider;
        if (typeof rawProvider === "string") mentioned.add(rawProvider);
        else if (typeof rawId === "string" && rawId.includes(":")) mentioned.add(rawId.split(":")[0]);
        const res = validateEntry(rawList[i]);
        if (!res.ok) {
          warnings.push(`${globalFile}[${i}]: ${res.reason}`);
          continue;
        }
        if (res.disabled) continue;
        const idx = entries.findIndex((e) => e.id === res.entry.id);
        if (idx >= 0) entries[idx] = res.entry;
        else entries.push(res.entry);
      }
    }
  }

  // A catalog seeded before a provider existed has no entry for it: add that provider's seed entries so a machine
  // with only that CLI still gets suggestions. Providers the user keeps entries for are never touched.
  if (mentioned) {
    for (const e of SEED_CATALOG) {
      if (!mentioned.has(e.provider)) entries.push(...cloneEntries([e]));
    }
  }

  if (repoRoot) {
    const repoFile = join(repoRoot, ".kb", "workers.json");
    if (existsSync(repoFile)) {
      const rawList = readRawList(repoFile, warnings);
      if (rawList) {
        for (let i = 0; i < rawList.length; i++) {
          const res = validateEntry(rawList[i]);
          if (!res.ok) {
            warnings.push(`${repoFile}[${i}]: ${res.reason}`);
            continue;
          }
          if (res.disabled) {
            entries = entries.filter((e) => e.id !== res.id);
          } else {
            const idx = entries.findIndex((e) => e.id === res.entry.id);
            if (idx >= 0) entries[idx] = res.entry;
            else entries.push(res.entry);
          }
        }
      }
    }
  }

  return { entries, warnings };
}
