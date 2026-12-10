import { describe, expect, test } from "bun:test";
import { COVERAGE_TOLERANCE_LINES, COVERAGE_TOLERANCE_RATIO, isFullyRead } from "../src/workers/fanout.ts";
import { MAX_PROMPT_LINES_PER_FILE, fileSummarySpec } from "../src/specs/file-summary.ts";
import { DOCS_SPEC_VERSION, docsPassSpec } from "../src/specs/docs-pass.ts";

const mk = (n: number) => Array.from({ length: n }, (_, i) => `line${i}`).join("\n");
const cf = (path: string, n: number) => ({ path, lines: n, content: mk(n) });

describe("coverage tolerance", () => {
  test("constants", () => {
    expect(COVERAGE_TOLERANCE_RATIO).toBe(0.95);
    expect(COVERAGE_TOLERANCE_LINES).toBe(5);
  });
  test("small files: within 5 lines is full", () => {
    expect(isFullyRead(158, 163)).toBe(true);
    expect(isFullyRead(172, 175)).toBe(true);
    expect(isFullyRead(155, 163)).toBe(true);
    expect(isFullyRead(15, 20)).toBe(true);
    expect(isFullyRead(14, 20)).toBe(false);
  });
  test("long files: 95% is full", () => {
    expect(isFullyRead(950, 1000)).toBe(true);
    expect(isFullyRead(949, 1000)).toBe(false);
    expect(isFullyRead(295, 905)).toBe(false);
  });
});

describe("file-summary prompt", () => {
  test("version bumped", () => expect(fileSummarySpec.version).toBe("file-summary@4"));
  test("header states the real line count", () => {
    expect(fileSummarySpec.prompt([cf("a.ts", 1500)])).toContain("=== FILE: a.ts (1500 lines) ===");
    expect(fileSummarySpec.prompt([cf("big.ts", 5000)])).toContain("=== FILE: big.ts (5000 lines, first 4000 shown) ===");
  });
  test("1500-line file appears whole", () => {
    const p = fileSummarySpec.prompt([cf("a.ts", 1500)]);
    expect(p).toContain("line0\n");
    expect(p).toContain("line1499");
    expect(p).not.toContain("truncated");
  });
  test("5000-line file is capped at 4000 lines and says so", () => {
    const p = fileSummarySpec.prompt([cf("big.ts", 5000)]);
    expect(p).toContain(`line${MAX_PROMPT_LINES_PER_FILE - 1}\n`);
    expect(p).not.toContain(`line${MAX_PROMPT_LINES_PER_FILE}\n`);
    expect(p).toContain("truncated");
  });
});

describe("docs-pass prompt", () => {
  test("version 3 and planned rule", () => {
    expect(DOCS_SPEC_VERSION).toBe("3");
    const p = docsPassSpec([], ["src/x.ts"]).prompt([cf("README.md", 3)]);
    expect(p).toContain("contains no files that implement it");
    expect(p).toContain("line2");
  });
});
