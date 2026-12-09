import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fitBudget,
  formatCalls,
  formatDefs,
  formatImports,
  formatOutline,
  type CallHit,
  type DefHit,
  type ImportHit,
} from "../src/code/budget.ts";
import type { CodeDef } from "../src/code/types.ts";
import { findSections, formatSections } from "../src/code/sections.ts";

describe("fitBudget", () => {
  test("returns joined lines when within budget", () => {
    const out = fitBudget(["line one", "line two"], 100);
    expect(out).toBe("line one\nline two");
  });

  test("returns empty string for empty input", () => {
    expect(fitBudget([], 100)).toBe("");
  });

  test("cuts at line boundary and appends omission line with larger suggested budget", () => {
    const lines = [
      "12345678901234567890",
      "abcdefghijklmnopqrst",
      "uvwxyz0123456789abcd",
      "efghijklmnopqrstuvwx",
      "yz0123456789abcdefgh",
    ];
    // 20 tokens = 80 chars; each line is 20 chars
    const out = fitBudget(lines, 20);
    const outLines = out.split("\n");
    expect(out.length).toBeLessThanOrEqual(80);
    // Every kept line must be intact (never cut mid-line)
    for (const line of outLines.slice(0, -1)) {
      expect(lines).toContain(line);
    }
    const last = outLines[outLines.length - 1];
    const m = /^… (\d+) more, raise budget=(\d+)$/.exec(last);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(lines.length - (outLines.length - 1));
    expect(Number(m![2])).toBeGreaterThan(20);
  });

  test("does not split a single oversized line", () => {
    const out = fitBudget(["x".repeat(200)], 10);
    expect(out).toMatch(/^… 1 more, raise budget=\d+$/);
  });
});

describe("formatOutline", () => {
  const defs: CodeDef[] = [
    { name: "Store", kind: "class", parent: null, line: 10, endLine: 40, signature: "export class Store {" },
    { name: "get", kind: "method", parent: "Store", line: 12, endLine: 20, signature: "get(id: string)" },
    { name: "helper", kind: "function", parent: null, line: 42, endLine: 50, signature: "function helper()" },
  ];

  test("formats header, nesting indent, and parent tag", () => {
    const out = formatOutline("kb/src/store.ts", defs);
    expect(out.split("\n")).toEqual([
      "kb/src/store.ts (3 defs)",
      "L10-40 class Store | export class Store {",
      "  L12-20 method get [Store] | get(id: string)",
      "L42-50 function helper | function helper()",
    ]);
  });

  test("includes note title, stale marker, at most 2 truncated body lines, and caps note at quarter budget", () => {
    const longLine = "a".repeat(200);
    const body = [longLine, "b2", "b3"].join("\n");
    const note = {
      id: "arch-store",
      title: "Store design",
      body,
      stale: true,
    };
    const out = formatOutline("kb/src/store.ts", defs, note);
    const lines = out.split("\n");
    expect(lines[0]).toBe("kb/src/store.ts (3 defs)");
    expect(lines[1]).toBe("kb: arch-store · Store design [STALE]");
    expect(lines[2]).toBe(`  ${"a".repeat(159)}…`);
    expect(lines[3]).toBe("  b2");
    expect(out).not.toContain("b3");

    // At tight budget 200 tokens (800 chars, quarter = 200 chars), note body (>160 chars) does not fit -> only kb: line
    const tight = formatOutline("kb/src/store.ts", defs, note, 200);
    const tightLines = tight.split("\n");
    expect(tightLines[1]).toBe("kb: arch-store · Store design [STALE]");
    expect(tightLines[2]).toBe("L10-40 class Store | export class Store {");
    expect(tight).not.toContain("b2");
  });
});

describe("formatDefs", () => {
  test("formats hits and attaches kb note title when present", () => {
    const hits: DefHit[] = [
      { path: "a.ts", name: "run", kind: "function", parent: null, line: 12, endLine: 40, signature: "export function run()" },
      { path: "b.ts", name: "run", kind: "method", parent: "Runner", line: 5, endLine: 15, signature: "run()" },
    ];
    const notes = new Map([["a.ts", "Entry point"]]);
    const out = formatDefs("run", hits, notes);
    expect(out.split("\n")).toEqual([
      "a.ts:L12-40 function run | export function run()",
      "  kb: Entry point",
      "b.ts:L5-15 method run | run()",
    ]);
  });
});

describe("formatCalls", () => {
  test("sorts by level asc, score desc, path, then line, and formats depth", () => {
    const hits: CallHit[] = [
      { path: "z.ts", line: 10, callee: "fn", inDef: "alpha", confidence: "inferred", score: 0.95 },
      { path: "a.ts", line: 33, callee: "fn", inDef: "beta", confidence: "inferred", score: 0.95, level: 2 },
      { path: "m.ts", line: 7, callee: "fn", inDef: null, confidence: "ambiguous", score: 0.55, level: 1 },
      { path: "a.ts", line: 12, callee: "fn", inDef: "gamma", confidence: "extracted", score: 0.85 },
      { path: "a.ts", line: 4, callee: "fn", inDef: "delta", confidence: "extracted", score: 0.85 },
    ];
    const out = formatCalls("callers of fn", hits);
    expect(out.split("\n")).toEqual([
      "callers of fn",
      "z.ts:L10 fn in alpha (inferred 0.95)",
      "a.ts:L4 fn in delta (extracted 0.85)",
      "a.ts:L12 fn in gamma (extracted 0.85)",
      "m.ts:L7 fn (ambiguous 0.55)",
      "a.ts:L33 fn in beta (inferred 0.95) [depth 2]",
    ]);
  });

  test("prints distinct callee names on every line for callees output", () => {
    const hits: CallHit[] = [
      { path: "src/app.ts", line: 33, callee: "helperA", inDef: "runApp", confidence: "inferred", score: 0.95 },
      { path: "src/app.ts", line: 34, callee: "helperB", inDef: "runApp", confidence: "ambiguous", score: 0.2, level: 2 },
    ];
    const out = formatCalls("callees of runApp", hits);
    expect(out.split("\n")).toEqual([
      "callees of runApp",
      "src/app.ts:L33 helperA in runApp (inferred 0.95)",
      "src/app.ts:L34 helperB in runApp (ambiguous 0.20) [depth 2]",
    ]);
  });
});

describe("formatImports", () => {
  test("renders resolved and unresolved imports", () => {
    const hits: ImportHit[] = [
      { path: "a.ts", line: 3, source: "./b", resolved: "src/b.ts" },
      { path: "a.ts", line: 4, source: "node:fs", resolved: null },
    ];
    const out = formatImports("imports of a.ts", hits);
    expect(out.split("\n")).toEqual([
      "imports of a.ts",
      "a.ts:L3 ./b -> src/b.ts",
      "a.ts:L4 node:fs",
    ]);
  });
});

describe("findSections and formatSections", () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-sections-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "kb-sections-outside-"));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  writeFileSync(join(outsideDir, "secret.md"), "# Secret Heading\nDo not leak.\n", "utf8");

  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(
    join(dir, "docs", "guide.md"),
    [
      "# Guide",
      "",
      "Intro text.",
      "",
      "## Budget Rules",
      "Keep answers short.",
      "",
      "### Subheading",
      "Still part of Budget Rules.",
      "",
      "```sh",
      "## Not a heading",
      "```",
      "",
      "## Other Section",
      "Should not appear.",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "README.md"),
    [
      "# Project",
      "",
      "## Budget Rules Extended",
      "Substring match only.",
      "",
    ].join("\n"),
    "utf8",
  );

  test("prefers exact case-insensitive match and stops at same or higher heading", () => {
    const matches = findSections(dir, "budget rules", ["docs/guide.md", "README.md"]);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      path: "docs/guide.md",
      line: 5,
      level: 2,
      heading: "Budget Rules",
    });
    expect(matches[0].text).toContain("Keep answers short.");
    expect(matches[0].text).toContain("### Subheading");
    expect(matches[0].text).toContain("## Not a heading");
    expect(matches[0].text).not.toContain("Other Section");
    expect(matches[0].text).not.toContain("Should not appear.");
  });

  test("falls back to substring match when no exact match exists", () => {
    const matches = findSections(dir, "extended", ["docs/guide.md", "README.md"]);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      path: "README.md",
      line: 3,
      level: 2,
      heading: "Budget Rules Extended",
      text: "Substring match only.",
    });
  });

  test("formatSections formats header lines and respects budget", () => {
    const matches = findSections(dir, "budget rules", ["docs/guide.md"]);
    const full = formatSections(matches);
    expect(full.startsWith("docs/guide.md:L5 ## Budget Rules\n")).toBe(true);

    const tight = formatSections(matches, 12);
    expect(tight).toContain("raise budget=");
  });

  test("skips paths that escape root", () => {
    const absOutside = join(outsideDir, "secret.md");
    const relEscape = `../${outsideDir.split("/").pop()}/secret.md`;
    const nestedEscape = `docs/../../${outsideDir.split("/").pop()}/secret.md`;
    const matches = findSections(dir, "Secret Heading", [absOutside, relEscape, nestedEscape]);
    expect(matches).toEqual([]);
  });
});
