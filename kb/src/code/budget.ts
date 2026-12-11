import type { CodeDef } from "./types.ts";

export const CHARS_PER_TOKEN = 4;
export const DEFAULT_BUDGET_TOKENS = 2000;

export interface DefHit extends CodeDef {
  path: string;
}

export interface CallHit {
  path: string;
  line: number;
  callee: string;
  inDef: string | null;
  confidence: "extracted" | "inferred" | "ambiguous";
  score: number;
  level?: number;
}

export interface ImportHit {
  path: string;
  line: number;
  source: string;
  resolved: string | null;
}

export interface OutlineNote {
  id: string;
  title: string;
  body: string;
  stale: boolean;
}

/**
 * Join lines within a token budget (~4 chars/token) without splitting a line.
 * When lines are omitted, append a single summary line with a larger suggested budget.
 */
export function fitBudget(lines: string[], budgetTokens = DEFAULT_BUDGET_TOKENS): string {
  if (lines.length === 0) return "";
  const charBudget = Math.max(0, Math.floor(budgetTokens * CHARS_PER_TOKEN));
  const full = lines.join("\n");
  if (full.length <= charBudget) return full;

  const suggested = Math.ceil(full.length / CHARS_PER_TOKEN);
  const kept: string[] = [];
  let used = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextLen = (kept.length > 0 ? used + 1 : 0) + line.length;
    const afterRemaining = lines.length - (i + 1);
    const afterSuffix =
      afterRemaining > 0 ? `\n… ${afterRemaining} more, raise budget=${suggested}` : "";
    if (nextLen + afterSuffix.length <= charBudget) {
      kept.push(line);
      used = nextLen;
    } else {
      break;
    }
  }

  const omitted = lines.length - kept.length;
  const omissionLine = `… ${omitted} more, raise budget=${suggested}`;
  return kept.length > 0 ? `${kept.join("\n")}\n${omissionLine}` : omissionLine;
}

const FUNCTION_KINDS = new Set(["function", "method", "arrow"]);

/** `L88-224 export function f(a: string): void`; kind and name are only spelled out when the signature does not show the name. */
function formatDefLine(def: CodeDef, prefix = ""): string {
  const indent = def.parent ? "  " : "";
  const sig = def.signature.replace(/\s*\{\s*$/, "").trim();
  const text = sig && sig.includes(def.name) ? sig : `${def.kind} ${def.name}${sig ? ` | ${sig}` : ""}`;
  const parent = def.parent ? ` [${def.parent}]` : "";
  return `${indent}${prefix}L${def.line}-${def.endLine} ${truncateLine(text, 110)}${parent}`;
}

/** Defs declared inside a function body are implementation detail, not structure. */
function isLocalDef(def: CodeDef, all: CodeDef[]): boolean {
  if (!def.parent) return false;
  const parent = all.find((d) => d.name === def.parent && d.line <= def.line && d.endLine >= def.endLine);
  return !!parent && FUNCTION_KINDS.has(parent.kind);
}

function truncateLine(line: string, max = 160): string {
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1)}…`;
}

export function formatOutline(
  path: string,
  defs: CodeDef[],
  note?: OutlineNote,
  budgetTokens = DEFAULT_BUDGET_TOKENS,
): string {
  const lines: string[] = [`${path} (${defs.length} defs)`];
  if (note) {
    const noteHeader = `kb: ${note.id} · ${note.title}${note.stale ? " [STALE]" : ""}`;
    const bodyLines = note.body
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0)
      .slice(0, 2)
      .map((l) => `  ${truncateLine(l, 160)}`);
    const fullNoteLines = [noteHeader, ...bodyLines];
    const maxNoteChars = Math.floor(Math.max(0, Math.floor(budgetTokens * CHARS_PER_TOKEN)) / 4);
    if (fullNoteLines.join("\n").length <= maxNoteChars) {
      lines.push(...fullNoteLines);
    } else {
      lines.push(noteHeader);
    }
  }
  for (const def of defs) {
    if (!isLocalDef(def, defs)) lines.push(formatDefLine(def));
  }
  return fitBudget(lines, budgetTokens);
}

function lookupNoteTitle(
  notesByPath: ReadonlyMap<string, string> | Record<string, string> | undefined,
  path: string,
): string | undefined {
  if (!notesByPath) return undefined;
  if (typeof (notesByPath as ReadonlyMap<string, string>).get === "function") {
    return (notesByPath as ReadonlyMap<string, string>).get(path);
  }
  return (notesByPath as Record<string, string>)[path];
}

export function formatDefs(
  name: string,
  hits: DefHit[],
  notesByPath?: ReadonlyMap<string, string> | Record<string, string>,
  budgetTokens = DEFAULT_BUDGET_TOKENS,
): string {
  if (hits.length === 0) return fitBudget([`No definitions found for ${name}.`], budgetTokens);
  const lines: string[] = [];
  for (const hit of hits) {
    const sig = hit.signature ? ` | ${hit.signature}` : "";
    lines.push(`${hit.path}:L${hit.line}-${hit.endLine} ${hit.kind} ${hit.name}${sig}`);
    const noteTitle = lookupNoteTitle(notesByPath, hit.path);
    if (noteTitle) lines.push(`  kb: ${noteTitle}`);
  }
  return fitBudget(lines, budgetTokens);
}

export function formatCalls(
  title: string,
  hits: CallHit[],
  budgetTokens = DEFAULT_BUDGET_TOKENS,
): string {
  if (hits.length === 0) return fitBudget([`${title}: none`], budgetTokens);

  const sorted = [...hits].sort(
    (a, b) =>
      (a.level ?? 1) - (b.level ?? 1) ||
      b.score - a.score ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.line - b.line,
  );

  const lines: string[] = [title];
  for (const hit of sorted) {
    const where = hit.inDef ? ` in ${hit.inDef}` : "";
    const depth = hit.level !== undefined && hit.level > 1 ? ` [depth ${hit.level}]` : "";
    lines.push(`${hit.path}:L${hit.line} ${hit.callee}${where} (${hit.confidence} ${hit.score.toFixed(2)})${depth}`);
  }
  return fitBudget(lines, budgetTokens);
}

export function formatImports(
  title: string,
  hits: ImportHit[],
  budgetTokens = DEFAULT_BUDGET_TOKENS,
): string {
  if (hits.length === 0) return fitBudget([`${title}: none`], budgetTokens);
  const lines: string[] = [title];
  for (const hit of hits) {
    const target = hit.resolved ? `${hit.source} -> ${hit.resolved}` : hit.source;
    lines.push(`${hit.path}:L${hit.line} ${target}`);
  }
  return fitBudget(lines, budgetTokens);
}
