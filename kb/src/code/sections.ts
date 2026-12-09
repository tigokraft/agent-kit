import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { DEFAULT_BUDGET_TOKENS, fitBudget } from "./budget.ts";

export interface SectionMatch {
  path: string;
  line: number;
  level: number;
  heading: string;
  text: string;
}

interface ParsedHeading {
  index: number;
  line: number;
  level: number;
  heading: string;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

function parseHeadings(lines: string[]): ParsedHeading[] {
  const headings: ParsedHeading[] = [];
  let inFence = false;
  let fenceChar = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    const m = HEADING_RE.exec(line);
    if (m) {
      headings.push({
        index: i,
        line: i + 1,
        level: m[1].length,
        heading: m[2].trim(),
      });
    }
  }
  return headings;
}

function extractSectionText(lines: string[], headings: ParsedHeading[], headingIdx: number): string {
  const current = headings[headingIdx];
  let endLineIdx = lines.length;
  for (let j = headingIdx + 1; j < headings.length; j++) {
    if (headings[j].level <= current.level) {
      endLineIdx = headings[j].index;
      break;
    }
  }
  return lines.slice(current.index + 1, endLineIdx).join("\n").trim();
}

/**
 * Find markdown sections matching `heading` case-insensitively across repo-relative `files`.
 * Returns exact heading matches if any exist, otherwise substring matches.
 */
export function findSections(root: string, heading: string, files: string[]): SectionMatch[] {
  const needle = heading.trim().toLowerCase();
  if (!needle) return [];

  const exact: SectionMatch[] = [];
  const partial: SectionMatch[] = [];
  const rootAbs = resolve(root);

  for (const relPath of files) {
    const full = resolve(rootAbs, relPath);
    const rel = relative(rootAbs, full);
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
      continue;
    }
    let raw: string;
    try {
      raw = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    const headings = parseHeadings(lines);

    for (let i = 0; i < headings.length; i++) {
      const h = headings[i];
      const lower = h.heading.toLowerCase();
      if (lower === needle) {
        exact.push({
          path: relPath,
          line: h.line,
          level: h.level,
          heading: h.heading,
          text: extractSectionText(lines, headings, i),
        });
      } else if (lower.includes(needle)) {
        partial.push({
          path: relPath,
          line: h.line,
          level: h.level,
          heading: h.heading,
          text: extractSectionText(lines, headings, i),
        });
      }
    }
  }

  return exact.length > 0 ? exact : partial;
}

export function formatSections(
  matches: SectionMatch[],
  budgetTokens = DEFAULT_BUDGET_TOKENS,
): string {
  if (matches.length === 0) return fitBudget(["No matching sections."], budgetTokens);

  const lines: string[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (i > 0) lines.push("");
    lines.push(`${m.path}:L${m.line} ${"#".repeat(m.level)} ${m.heading}`);
    if (m.text) {
      for (const line of m.text.split(/\r?\n/)) {
        lines.push(line);
      }
    }
  }
  return fitBudget(lines, budgetTokens);
}
