import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { extractFile } from "../src/code/extract.ts";
import { CodeIndex, GENERATED_DIRS, codeIndexFor, shouldAbortShrink } from "../src/code/index.ts";
import { KbStore } from "../src/store.ts";
import { sandbox, write } from "./helpers.ts";

function seedRepo(repo: string): void {
  write(
    join(repo, "src/util.ts"),
    [
      "export function sharedHelper(n: number): number {",
      "  return n + 1;",
      "}",
      "",
      "export function dupName(): string {",
      '  return "from-util";',
      "}",
      "",
    ].join("\n"),
  );
  write(
    join(repo, "src/mid.ts"),
    [
      'import { sharedHelper, dupName } from "./util";',
      "",
      "export function midStep(x: number): number {",
      "  dupName();",
      "  return sharedHelper(x);",
      "}",
      "",
      "export function dupName(): string {",
      '  return "from-mid";',
      "}",
      "",
    ].join("\n"),
  );
  write(
    join(repo, "src/sub/index.ts"),
    [
      "export function subVal(): number {",
      "  return 42;",
      "}",
      "",
    ].join("\n"),
  );
  write(
    join(repo, "src/app.ts"),
    [
      'import { readFileSync } from "node:fs";',
      'import { midStep } from "./mid";',
      'import { sharedHelper } from "./util";',
      'import { subVal } from "./sub";',
      "",
      "export function runApp(): number {",
      "  const a = midStep(1);",
      "  const b = sharedHelper(a);",
      "  dupName();",
      "  unknownFn();",
      "  void readFileSync;",
      "  return a + b + subVal();",
      "}",
      "",
    ].join("\n"),
  );
}

let sb: ReturnType<typeof sandbox>;
let store: KbStore;

beforeEach(() => {
  sb = sandbox();
  store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
});

afterEach(() => {
  store.close();
  rmSync(join(sb.repo, ".."), { recursive: true, force: true });
});

describe("CodeIndex incremental refresh", () => {
  test("first refresh parses all, second parses 0, edit parses one, delete removes rows", async () => {
    seedRepo(sb.repo);
    const idx = new CodeIndex(store.index(), sb.repo);

    const r1 = await idx.refresh();
    expect(r1).toEqual({ parsed: 4, removed: 0, unchanged: 0, errors: [] });
    expect(idx.stats()).toEqual({ files: 4, defs: 6, calls: 7 });

    const r2 = await idx.refresh();
    expect(r2).toEqual({ parsed: 0, removed: 0, unchanged: 4, errors: [] });
    expect(idx.stats()).toEqual({ files: 4, defs: 6, calls: 7 });

    write(
      join(sb.repo, "src/sub/index.ts"),
      [
        "export function subVal(): number {",
        "  return 42;",
        "}",
        "export function subExtra(): number {",
        "  return 1;",
        "}",
        "",
      ].join("\n"),
    );
    const r3 = await idx.refresh();
    expect(r3).toEqual({ parsed: 1, removed: 0, unchanged: 3, errors: [] });
    expect(idx.stats()).toEqual({ files: 4, defs: 7, calls: 7 });

    rmSync(join(sb.repo, "src/sub/index.ts"));
    const r4 = await idx.refresh();
    expect(r4).toEqual({ parsed: 0, removed: 1, unchanged: 3, errors: [] });
    expect(idx.stats()).toEqual({ files: 3, defs: 5, calls: 7 });
    expect(idx.outline("src/sub/index.ts")).toBeNull();
    expect(idx.imports("src/app.ts").find((i) => i.source === "./sub")?.resolved).toBeNull();
  });

  test("extraction error keeps previous rows and records path in errors", async () => {
    seedRepo(sb.repo);
    const idx = await codeIndexFor(store);
    expect(idx.outline("src/util.ts")?.map((d) => d.name)).toEqual(["sharedHelper", "dupName"]);

    write(join(sb.repo, "src/util.ts"), "export function changedOnly() {}\n");
    const r = await idx.refresh({
      extract: async (p, s) => {
        if (p === "src/util.ts") throw new Error("parse boom");
        return extractFile(p, s);
      },
    });
    expect(r.errors).toEqual(["src/util.ts"]);
    expect(r.parsed).toBe(0);
    expect(idx.outline("src/util.ts")?.map((d) => d.name)).toEqual(["sharedHelper", "dupName"]);
  });

  test("skips generated directories (.svelte-check, etc.), .d.ts and .min.js files", async () => {
    expect(GENERATED_DIRS.has(".svelte-check")).toBe(true);
    expect(GENERATED_DIRS.has("node_modules")).toBe(true);
    write(join(sb.repo, "src/ok.ts"), "export function okFn(): number { return 1; }\n");
    write(join(sb.repo, ".svelte-check/generated.ts"), "export function svelteGen(): void {}\n");
    write(join(sb.repo, "src/types.d.ts"), "export declare function dtsDecl(): void;\n");
    write(join(sb.repo, "static/app.min.js"), "function minFn(){return 1}\n");

    const idx = await codeIndexFor(store);
    expect(idx.stats().files).toBe(1);
    expect(idx.outline("src/ok.ts")?.map((d) => d.name)).toEqual(["okFn"]);
    expect(idx.outline(".svelte-check/generated.ts")).toBeNull();
    expect(idx.outline("src/types.d.ts")).toBeNull();
    expect(idx.outline("static/app.min.js")).toBeNull();
  });
});

describe("CodeIndex queries and confidence", () => {
  test("outline, defs, callers depth 2, callees, importers, imports, vocab, confidence", async () => {
    seedRepo(sb.repo);
    const idx = await codeIndexFor(store);

    // outline
    expect(idx.outline("src/missing.ts")).toBeNull();
    expect(idx.outline("src/util.ts")).toEqual([
      {
        name: "sharedHelper",
        kind: "function",
        parent: null,
        line: 1,
        endLine: 3,
        signature: "export function sharedHelper(n: number): number {",
      },
      {
        name: "dupName",
        kind: "function",
        parent: null,
        line: 5,
        endLine: 7,
        signature: "export function dupName(): string {",
      },
    ]);

    // defs exact + case-insensitive fallback
    expect(idx.defs("dupName")).toEqual([
      {
        path: "src/mid.ts",
        name: "dupName",
        kind: "function",
        parent: null,
        line: 8,
        endLine: 10,
        signature: "export function dupName(): string {",
      },
      {
        path: "src/util.ts",
        name: "dupName",
        kind: "function",
        parent: null,
        line: 5,
        endLine: 7,
        signature: "export function dupName(): string {",
      },
    ]);
    expect(idx.defs("SHAREDHELPER").map((d) => [d.path, d.name])).toEqual([["src/util.ts", "sharedHelper"]]);

    // callers depth 2 (unique name => inferred 0.95)
    expect(idx.callers("sharedHelper", 2)).toEqual([
      {
        path: "src/app.ts",
        line: 8,
        callee: "sharedHelper",
        inDef: "runApp",
        confidence: "inferred",
        score: 0.95,
        level: 1,
      },
      {
        path: "src/mid.ts",
        line: 5,
        callee: "sharedHelper",
        inDef: "midStep",
        confidence: "inferred",
        score: 0.95,
        level: 1,
      },
      {
        path: "src/app.ts",
        line: 7,
        callee: "midStep",
        inDef: "runApp",
        confidence: "inferred",
        score: 0.95,
        level: 2,
      },
    ]);

    // confidence for duplicated vs unknown names
    expect(idx.callers("dupName")).toEqual([
      {
        path: "src/app.ts",
        line: 9,
        callee: "dupName",
        inDef: "runApp",
        confidence: "inferred",
        score: 0.55,
        level: 1,
      },
      {
        path: "src/mid.ts",
        line: 4,
        callee: "dupName",
        inDef: "midStep",
        confidence: "inferred",
        score: 0.85,
        level: 1,
      },
    ]);
    expect(idx.callers("unknownFn")).toEqual([
      {
        path: "src/app.ts",
        line: 10,
        callee: "unknownFn",
        inDef: "runApp",
        confidence: "ambiguous",
        score: 0.2,
        level: 1,
      },
    ]);

    // callees
    expect(idx.callees("runApp")).toEqual([
      { path: "src/app.ts", line: 7, callee: "midStep", inDef: "runApp", confidence: "inferred", score: 0.95 },
      { path: "src/app.ts", line: 8, callee: "sharedHelper", inDef: "runApp", confidence: "inferred", score: 0.95 },
      { path: "src/app.ts", line: 9, callee: "dupName", inDef: "runApp", confidence: "inferred", score: 0.55 },
      { path: "src/app.ts", line: 10, callee: "unknownFn", inDef: "runApp", confidence: "ambiguous", score: 0.2 },
      { path: "src/app.ts", line: 12, callee: "subVal", inDef: "runApp", confidence: "inferred", score: 0.95 },
    ]);

    // importers & imports
    expect(idx.importers("src/util.ts")).toEqual([
      { path: "src/app.ts", line: 3, source: "./util", resolved: "src/util.ts" },
      { path: "src/mid.ts", line: 1, source: "./util", resolved: "src/util.ts" },
    ]);
    expect(idx.imports("src/app.ts")).toEqual([
      { path: "src/app.ts", line: 1, source: "node:fs", resolved: null },
      { path: "src/app.ts", line: 2, source: "./mid", resolved: "src/mid.ts" },
      { path: "src/app.ts", line: 3, source: "./util", resolved: "src/util.ts" },
      { path: "src/app.ts", line: 4, source: "./sub", resolved: "src/sub/index.ts" },
    ]);

    // vocab
    expect(idx.vocab()).toEqual(["app", "dup", "helper", "mid", "name", "run", "shared", "step", "sub", "val"]);
  });

  test("codeIndexFor throws when store.root is null", async () => {
    const globalStore = new KbStore(join(sb.home, "global"), null, "global");
    await expect(codeIndexFor(globalStore)).rejects.toThrow();
    globalStore.close();
  });
});

describe("shrink guard", () => {
  test("shouldAbortShrink boundary checks", () => {
    expect(shouldAbortShrink(0, 0, 0, 0)).toBe(false);
    expect(shouldAbortShrink(100, 50, 0, 10)).toBe(false);
    expect(shouldAbortShrink(100, 49, 0, 10)).toBe(true);
    expect(shouldAbortShrink(100, 49, 5, 10)).toBe(false);
    expect(shouldAbortShrink(100, 49, 4, 10)).toBe(true);
  });

  test("refresh aborts without writing when files disappear from listSourceFiles while still on disk", async () => {
    seedRepo(sb.repo);
    const idx = await codeIndexFor(store);
    expect(idx.stats()).toEqual({ files: 4, defs: 6, calls: 7 });

    // Ignoring 2 files holding 4 of 6 defs shrinks defs by >50% with 0 files deleted from disk.
    write(join(sb.repo, ".gitignore"), "src/util.ts\nsrc/mid.ts\n");
    const res = await idx.refresh();
    expect(res.aborted).toBeTruthy();
    expect(res.parsed).toBe(0);
    expect(res.removed).toBe(0);
    expect(idx.stats()).toEqual({ files: 4, defs: 6, calls: 7 });
    expect(idx.outline("src/util.ts")).not.toBeNull();
  });
});
