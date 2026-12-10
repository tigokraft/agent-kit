import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { extractFile } from "../src/code/extract.ts";
import { CodeIndex, GENERATED_DIRS, codeIndexFor, shouldAbortShrink } from "../src/code/index.ts";
import { extractorVersion } from "../src/code/version.ts";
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

  test("extractorVersion is a stable 12-char hex string", () => {
    expect(extractorVersion()).toMatch(/^[0-9a-f]{12}$/);
    expect(extractorVersion()).toBe(extractorVersion());
  });

  test("same extractor version: second refresh parses 0", async () => {
    seedRepo(sb.repo);
    const idx = new CodeIndex(store.index(), sb.repo);
    expect((await idx.refresh({ version: "v1" })).parsed).toBe(4);
    expect(await idx.refresh({ version: "v1" })).toEqual({ parsed: 0, removed: 0, unchanged: 4, errors: [] });
  });

  test("changed extractor version: second refresh re-parses all files", async () => {
    seedRepo(sb.repo);
    const idx = new CodeIndex(store.index(), sb.repo);
    await idx.refresh({ version: "v1" });
    const before = idx.stats();
    const r = await idx.refresh({ version: "v2" });
    expect(r).toEqual({ parsed: 4, removed: 0, unchanged: 0, errors: [] });
    expect(idx.stats()).toEqual(before);
    expect(await idx.refresh({ version: "v2" })).toEqual({ parsed: 0, removed: 0, unchanged: 4, errors: [] });
  });

  test("missing stored version (pre-versioned index) re-parses all files", async () => {
    seedRepo(sb.repo);
    const idx = new CodeIndex(store.index(), sb.repo);
    await idx.refresh({ version: "v1" });
    store.index().run("DELETE FROM code_meta");
    expect(await idx.refresh({ version: "v1" })).toEqual({ parsed: 4, removed: 0, unchanged: 0, errors: [] });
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

  test("migrates legacy code_files schema lacking mtime_ms/size by dropping and recreating code tables", async () => {
    const db = store.index();
    db.run("DROP TABLE IF EXISTS code_calls");
    db.run("DROP TABLE IF EXISTS code_imports");
    db.run("DROP TABLE IF EXISTS code_defs");
    db.run("DROP TABLE IF EXISTS code_files");
    db.run("CREATE TABLE code_files (path TEXT PRIMARY KEY, sha1 TEXT NOT NULL, lang TEXT NOT NULL)");
    db.run("CREATE TABLE code_defs (path TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, parent TEXT, line INTEGER NOT NULL, end_line INTEGER NOT NULL, signature TEXT NOT NULL)");
    db.run("CREATE TABLE code_imports (path TEXT NOT NULL, line INTEGER NOT NULL, source TEXT NOT NULL, resolved TEXT)");
    db.run("CREATE TABLE code_calls (path TEXT NOT NULL, line INTEGER NOT NULL, callee TEXT NOT NULL, in_def TEXT)");
    db.run("INSERT INTO code_files (path, sha1, lang) VALUES ('legacy.ts', '0000000000', 'typescript')");

    const idx = new CodeIndex(db, sb.repo);
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(code_files)").all().map((c) => c.name);
    expect(cols).toContain("mtime_ms");
    expect(cols).toContain("size");
    expect(idx.outline("legacy.ts")).toBeNull();

    write(join(sb.repo, "src/new.ts"), "export function newFn(): number { return 1; }\n");
    const r = await idx.refresh();
    expect(r).toEqual({ parsed: 1, removed: 0, unchanged: 0, errors: [] });
    expect(idx.outline("src/new.ts")?.map((d) => d.name)).toEqual(["newFn"]);
  });

  test("skips reading and hashing when mtime_ms and size match stored values", async () => {
    const file = join(sb.repo, "src/fast.ts");
    write(file, "export function oldFn(): number { return 1; }\n");
    const fixed = new Date(1_700_000_000_000);
    utimesSync(file, fixed, fixed);

    const idx = await codeIndexFor(store);
    expect(idx.outline("src/fast.ts")?.map((d) => d.name)).toEqual(["oldFn"]);

    // Same byte size and restored mtime: refresh must skip reading/hashing and keep old defs.
    write(file, "export function newFn(): number { return 2; }\n");
    utimesSync(file, fixed, fixed);
    const r1 = await idx.refresh();
    expect(r1).toEqual({ parsed: 0, removed: 0, unchanged: 1, errors: [] });
    expect(idx.outline("src/fast.ts")?.map((d) => d.name)).toEqual(["oldFn"]);

    // Updating mtime triggers re-read and picks up the new definition.
    const bumped = new Date(1_700_000_005_000);
    utimesSync(file, bumped, bumped);
    const r2 = await idx.refresh();
    expect(r2).toEqual({ parsed: 1, removed: 0, unchanged: 0, errors: [] });
    expect(idx.outline("src/fast.ts")?.map((d) => d.name)).toEqual(["newFn"]);
  });

  test("skips files larger than 1,000,000 bytes", async () => {
    write(join(sb.repo, "src/small.ts"), "export function smallFn(): void {}\n");
    write(join(sb.repo, "src/huge.ts"), `export function hugeFn(): void {}\n${"//".repeat(500_000)}\n`);

    const idx = new CodeIndex(store.index(), sb.repo);
    const r = await idx.refresh({ listFiles: () => ["src/small.ts", "src/huge.ts"] });
    expect(r).toEqual({ parsed: 1, removed: 0, unchanged: 0, errors: [] });
    expect(idx.outline("src/small.ts")?.map((d) => d.name)).toEqual(["smallFn"]);
    expect(idx.outline("src/huge.ts")).toBeNull();
  });

  test("listed file that cannot be read (ENOENT or non-file) is treated as gone", async () => {
    write(join(sb.repo, "src/keep.ts"), "export function keepFn(): void {}\n");
    write(join(sb.repo, "src/vanish.ts"), "export function vanishFn(): void {}\n");
    write(join(sb.repo, "src/badread.ts"), "export function badreadFn(): void {}\n");
    const files = ["src/keep.ts", "src/vanish.ts", "src/badread.ts"];

    const idx = new CodeIndex(store.index(), sb.repo);
    expect(await idx.refresh({ listFiles: () => files })).toEqual({ parsed: 3, removed: 0, unchanged: 0, errors: [] });

    rmSync(join(sb.repo, "src/vanish.ts"));
    rmSync(join(sb.repo, "src/badread.ts"));
    mkdirSync(join(sb.repo, "src/badread.ts"));

    const r = await idx.refresh({ listFiles: () => files });
    expect(r).toEqual({ parsed: 0, removed: 2, unchanged: 1, errors: [] });
    expect(idx.outline("src/keep.ts")?.map((d) => d.name)).toEqual(["keepFn"]);
    expect(idx.outline("src/vanish.ts")).toBeNull();
    expect(idx.outline("src/badread.ts")).toBeNull();
    expect(idx.stats().files).toBe(1);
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

  test("resolveImport handles TS twins, all supported extensions/indexes, and directory-only specifiers", async () => {
    write(join(sb.repo, "index.tsx"), "export const rootIdx = 1;\n");
    write(join(sb.repo, "src/index.mts"), "export const srcIdx = 1;\n");
    write(join(sb.repo, "src/twinJs.ts"), "export const a = 1;\n");
    write(join(sb.repo, "src/twinJs.js"), "export const a = 1;\n");
    write(join(sb.repo, "src/twinJsx.tsx"), "export const b = 1;\n");
    write(join(sb.repo, "src/twinMjs.mts"), "export const c = 1;\n");
    write(join(sb.repo, "src/twinCjs.cts"), "export const d = 1;\n");
    write(join(sb.repo, "src/plainJs.js"), "export const e = 1;\n");
    write(join(sb.repo, "src/plainMts.mts"), "export const f = 1;\n");
    write(join(sb.repo, "src/plainCts.cts"), "export const g = 1;\n");
    write(join(sb.repo, "src/plainJsx.jsx"), "export const h = 1;\n");
    write(join(sb.repo, "src/Comp.svelte"), "<script>export let x = 1;</script>\n");
    write(join(sb.repo, "src/Page.astro"), "---\nconst p = 1;\n---\n");
    write(join(sb.repo, "src/dirTsx/index.tsx"), "export const i = 1;\n");
    write(join(sb.repo, "src/dirMts/index.mts"), "export const j = 1;\n");
    write(join(sb.repo, "src/dirMjs/index.mjs"), "export const k = 1;\n");
    write(join(sb.repo, "src/dirJsx/index.jsx"), "export const l = 1;\n");
    write(join(sb.repo, "src/sub.ts"), "export const notDir = 1;\n");
    mkdirSync(join(sb.repo, "src/sub"), { recursive: true });
    write(join(sb.repo, "src/caller.ts"), [
      'import "./twinJs.js";',
      'import "./twinJsx.jsx";',
      'import "./twinMjs.mjs";',
      'import "./twinCjs.cjs";',
      'import "./plainJs.js";',
      'import "./plainMts";',
      'import "./plainCts";',
      'import "./plainJsx";',
      'import "./Comp";',
      'import "./Page";',
      'import "./dirTsx";',
      'import "./dirMts";',
      'import "./dirMjs";',
      'import "./dirJsx";',
      'import "./sub/";',
      'import ".";',
      'import "..";',
    ].join("\n"));

    const idx = await codeIndexFor(store);
    const resolvedBySource = new Map(idx.imports("src/caller.ts").map((i) => [i.source, i.resolved]));
    expect(resolvedBySource.get("./twinJs.js")).toBe("src/twinJs.ts");
    expect(resolvedBySource.get("./twinJsx.jsx")).toBe("src/twinJsx.tsx");
    expect(resolvedBySource.get("./twinMjs.mjs")).toBe("src/twinMjs.mts");
    expect(resolvedBySource.get("./twinCjs.cjs")).toBe("src/twinCjs.cts");
    expect(resolvedBySource.get("./plainJs.js")).toBe("src/plainJs.js");
    expect(resolvedBySource.get("./plainMts")).toBe("src/plainMts.mts");
    expect(resolvedBySource.get("./plainCts")).toBe("src/plainCts.cts");
    expect(resolvedBySource.get("./plainJsx")).toBe("src/plainJsx.jsx");
    expect(resolvedBySource.get("./Comp")).toBe("src/Comp.svelte");
    expect(resolvedBySource.get("./Page")).toBe("src/Page.astro");
    expect(resolvedBySource.get("./dirTsx")).toBe("src/dirTsx/index.tsx");
    expect(resolvedBySource.get("./dirMts")).toBe("src/dirMts/index.mts");
    expect(resolvedBySource.get("./dirMjs")).toBe("src/dirMjs/index.mjs");
    expect(resolvedBySource.get("./dirJsx")).toBe("src/dirJsx/index.jsx");
    expect(resolvedBySource.get("./sub/")).toBeNull();
    expect(resolvedBySource.get(".")).toBe("src/index.mts");
    expect(resolvedBySource.get("..")).toBe("index.tsx");
  });

  test("callers/callees batch def-path queries and treat non-finite depth as 1", async () => {
    seedRepo(sb.repo);
    const idx = await codeIndexFor(store);

    const db = idx.db;
    const origQuery = db.query.bind(db);
    const defQueries: string[] = [];
    db.query = ((sql: string) => {
      if (/\bFROM\s+code_defs\b/i.test(sql)) defQueries.push(sql);
      return origQuery(sql);
    }) as unknown as typeof db.query;

    try {
      const callees = idx.callees("runApp");
      expect(callees).toHaveLength(5);
      expect(defQueries).toHaveLength(1);

      defQueries.length = 0;
      const callers = idx.callers("sharedHelper", 2);
      expect(callers).toHaveLength(3);
      expect(defQueries).toHaveLength(1);
    } finally {
      db.query = origQuery;
    }

    const d1 = idx.callers("sharedHelper", 1);
    expect(idx.callers("sharedHelper", Number.NaN)).toEqual(d1);
    expect(idx.callers("sharedHelper", Number.POSITIVE_INFINITY)).toEqual(d1);
    expect(idx.callers("sharedHelper", Number.NEGATIVE_INFINITY)).toEqual(d1);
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

  test("version change is not a shrink: rebuild proceeds where the same-version refresh would abort", async () => {
    seedRepo(sb.repo);
    const idx = new CodeIndex(store.index(), sb.repo);
    await idx.refresh({ version: "v1" });
    expect(idx.stats()).toEqual({ files: 4, defs: 6, calls: 7 });

    // Same shape as the abort test above: listing drops 2 files holding 4 of 6 defs, none deleted from disk.
    const files = ["src/app.ts", "src/sub/index.ts"];
    const same = await idx.refresh({ version: "v1", listFiles: () => files });
    expect(same.aborted).toBeTruthy();
    expect(idx.stats()).toEqual({ files: 4, defs: 6, calls: 7 });

    const r = await idx.refresh({ version: "v2", listFiles: () => files });
    expect(r.aborted).toBeUndefined();
    expect(r).toEqual({ parsed: 2, removed: 0, unchanged: 0, errors: [] });
    expect(idx.stats().files).toBe(2);
    expect(idx.indexedFiles()).toEqual(files);
  });
});
