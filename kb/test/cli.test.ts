import { expect, test } from "bun:test";
import { join } from "node:path";
import { HELP, parseArgs } from "../src/cli.ts";
import { sandbox, write } from "./helpers.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
async function kb(sb: ReturnType<typeof sandbox>, args: string[], stdin?: string) {
  const p = Bun.spawn(["bun", cli, ...args], { cwd: sb.repo, env: { ...process.env, ...sb.env }, stdin: stdin === undefined ? "ignore" : new Response(stdin), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

test("parseArgs: value flags, boolean flags, = syntax, positionals", () => {
  expect(parseArgs(["bootstrap", "--force", "--model", "m", "--concurrency=4", "--repo", "/x"])).toEqual({
    cmd: "bootstrap",
    pos: [],
    flags: { force: true, model: "m", concurrency: "4", repo: "/x" },
  });
  expect(parseArgs(["search", "two", "words", "--limit", "3"]).pos).toEqual(["two", "words"]);
  expect(parseArgs(["callers", "greet", "--depth", "2", "--budget", "500"])).toEqual({
    cmd: "callers",
    pos: ["greet"],
    flags: { depth: "2", budget: "500" },
  });
});

test("--help prints the usage text", async () => {
  const sb = sandbox();
  const r = await kb(sb, ["--help"]);
  expect(r.out.trim()).toBe(HELP);
  expect(HELP).toContain("kb sync                                                             commit + pull + push ~/.kb/global");
});

test("put reads the body from stdin and prints saved [scope] id", async () => {
  const sb = sandbox();
  const r = await kb(sb, ["put", "--type", "gotcha", "--title", "A trap", "--tags", "x,y", "--paths", "a.txt"], "- bullet one\n- bullet two\n");
  expect(r.out.trim()).toBe("saved [repo] gotcha-a-trap");
  const g = await kb(sb, ["get", "gotcha-a-trap"]);
  expect(g.out).toContain("[repo] gotcha-a-trap · gotcha · A trap [STALE: a.txt (missing)]\ntags: x, y | paths: a.txt | updated: ");
  expect(g.out).toContain(" by cli\n- bullet one\n- bullet two");
  const gl = await kb(sb, ["put", "--type", "note", "--title", "G", "--scope", "global"], "- x");
  expect(gl.out.trim()).toBe("saved [global] note-g");
});

test("put without required flags prints the usage and fails", async () => {
  const sb = sandbox();
  const r = await kb(sb, ["put", "--type", "note"], "body");
  expect(r.code).toBe(1);
  expect(r.err.trim()).toBe("usage: echo <body> | kb put --type <t> --title <t> [--tags a,b] [--paths x,y] [--id id] [--scope global] [--source s] [--confidence c] [--verified YYYY-MM-DD]");
});

test("search output omits the type (CLI format) and get reports missing ids", async () => {
  const sb = sandbox();
  await kb(sb, ["put", "--type", "decision", "--title", "Use bun", "--tags", "t"], "- bun it is");
  const s = await kb(sb, ["search", "bun"]);
  expect(s.out).toMatch(/^\[repo\] decision-use-bun · Use bun\n  - bun it is/);
  expect((await kb(sb, ["get", "nope"])).code).toBe(1);
});

test("search and reindex work on a kb.jsonl that has no index yet", async () => {
  const sb = sandbox();
  const entry = (id: string, title: string, body: string) => JSON.stringify({ id, type: "note", title, author: "t", updated: "2026-01-01", body });
  write(
    join(sb.repo, ".kb/kb.jsonl"),
    `${entry("note-bin", "Trash folders", "- emptied weekly")}\n${entry("note-net", "Retry proxy", "- opt in")}\n${entry("note-ui", "Restore dialog", "- lists what is in the trash")}\n`,
  );
  const r = await kb(sb, ["search", "trash"]);
  expect(r.code).toBe(0);
  const ids = r.out.split("\n").filter((l) => l.startsWith("[repo]")).map((l) => l.split(" ")[1]);
  expect(ids.sort()).toEqual(["note-bin", "note-ui"]);
  const reindex = await kb(sb, ["reindex"]);
  expect(reindex.out).toContain("reindexed [repo] 3 entries");
});

test("outline, def, callers, section, and code-stats work on a repo", async () => {
  const sb = sandbox();
  write(
    join(sb.repo, "src/lib.ts"),
    [
      "export function greet(who: string): string {",
      '  return "hi " + who;',
      "}",
      "",
    ].join("\n"),
  );
  write(
    join(sb.repo, "src/app.ts"),
    [
      'import { greet } from "./lib";',
      "",
      "export function startApp(): string {",
      "  const fn = greet;",
      "  void fn;",
      '  return greet("world");',
      "}",
      "",
    ].join("\n"),
  );
  write(
    join(sb.repo, "README.md"),
    [
      "# App",
      "",
      "## Getting Started",
      "Run `startApp()`.",
      "",
    ].join("\n"),
  );

  const outline = await kb(sb, ["outline", "src/lib.ts"]);
  expect(outline.code).toBe(0);
  expect(outline.out).toContain("src/lib.ts (1 defs)");
  expect(outline.out).toContain("L1-3 export function greet(who: string): string");

  const def = await kb(sb, ["def", "greet"]);
  expect(def.code).toBe(0);
  expect(def.out).toContain("src/lib.ts:L1-3 function greet");

  const callers = await kb(sb, ["callers", "greet", "--depth", "1", "--budget", "500"]);
  expect(callers.code).toBe(0);
  expect(callers.out).toContain("src/app.ts:L6 greet in startApp (inferred 0.95)");
  expect(callers.out).toContain("text-only mentions: 3 (src/app.ts:L1, src/app.ts:L4, src/lib.ts:L1)");

  const section = await kb(sb, ["section", "Getting Started"]);
  expect(section.code).toBe(0);
  expect(section.out).toContain("README.md:L3 ## Getting Started");
  expect(section.out).toContain("Run `startApp()`.");

  const stats = await kb(sb, ["code-stats"]);
  expect(stats.code).toBe(0);
  expect(stats.out).toContain("code index: 2 files, 2 defs, 1 calls");

  const symSearch = await kb(sb, ["search", "startApp"]);
  expect(symSearch.code).toBe(0);
  expect(symSearch.out).toContain("symbols:\nsrc/app.ts:L3 function startApp");

  const missSearch = await kb(sb, ["search", "gre"]);
  expect(missSearch.code).toBe(0);
  expect(missSearch.out).toContain("no hits; closest index words: greet");

  // Fix 6: --depth is clamped to 1..3
  const deepCallers = await kb(sb, ["callers", "greet", "--depth", "10"]);
  expect(deepCallers.code).toBe(0);
  expect(deepCallers.out).toContain("src/app.ts:L6 greet in startApp");

  // Fix 2: renderCallers total output fits within budget * 4 characters
  const tightCallers = await kb(sb, ["callers", "greet", "--budget", "30"]);
  expect(tightCallers.code).toBe(0);
  expect(tightCallers.out.trimEnd().length).toBeLessThanOrEqual(30 * 4);
  expect(tightCallers.out).toContain("text-only mentions: 3");

  // Fix 3: paths escaping repo root print "path outside repo"
  for (const sub of ["outline", "importers", "imports"]) {
    const esc = await kb(sb, [sub, "../outside.ts"]);
    expect(esc.code).toBe(0);
    expect(esc.out.trim()).toBe("path outside repo");
  }
});

test("kb feedback records outcomes and rejects bad usage", async () => {
  const sb = sandbox();
  await kb(sb, ["put", "--type", "note", "--title", "Fb", "--paths", ""], "- body");
  const ok = await kb(sb, ["feedback", "wrong", "note-fb", "--note", "stale claim"]);
  expect(ok.code).toBe(0);
  expect(ok.out).toContain("recorded [repo] wrong note-fb");
  const dead = await kb(sb, ["feedback", "dead_end", "--query", "where is billing"]);
  expect(dead.out).toContain('recorded [repo] dead_end "where is billing"');
  const bad = await kb(sb, ["feedback", "meh"]);
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("usage: kb feedback");
  expect((await kb(sb, ["feedback", "wrong", "missing-id"])).code).toBe(1);
});
