import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sandbox, write } from "./helpers.ts";

const server = join(import.meta.dir, "../src/server.ts");
const sb = sandbox();
let proc: ReturnType<typeof Bun.spawn>;
let buf = "";
const waiters = new Map<number, (v: any) => void>();
let nextId = 1;

async function pump() {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  }
}

function rpc(method: string, params: object = {}): Promise<any> {
  const id = nextId++;
  const p = new Promise((res) => waiters.set(id, res));
  (proc.stdin as any).write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return p;
}
const call = async (name: string, args: object) => (await rpc("tools/call", { name, arguments: args })).result.content[0].text as string;

beforeAll(async () => {
  proc = Bun.spawn(["bun", server], { cwd: sb.repo, env: { ...process.env, ...sb.env }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  pump();
  const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  expect(init.result.serverInfo.name).toBe("kb");
  expect(init.result.instructions).toContain("call kb_map once");
  expect(init.result.instructions).toContain("kb_outline");
  (proc.stdin as any).write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
});
afterAll(() => proc.kill());

test("tools/list exposes all 14 kb tools", async () => {
  const res = await rpc("tools/list");
  expect(res.result.tools.map((t: any) => t.name).sort()).toEqual([
    "kb_callees",
    "kb_callers",
    "kb_def",
    "kb_delete",
    "kb_feedback",
    "kb_get",
    "kb_importers",
    "kb_imports",
    "kb_map",
    "kb_outline",
    "kb_put",
    "kb_search",
    "kb_section",
    "kb_stale",
  ]);
  const put = res.result.tools.find((t: any) => t.name === "kb_put");
  expect(put.inputSchema.required).toEqual(["type", "title", "body"]);
  expect(put.inputSchema.properties.type.enum).toContain("decision");
});

test("put defaults to the repo scope, get/search/map/stale/delete work end to end", async () => {
  expect(await call("kb_put", { type: "gotcha", title: "Heredoc trap", body: "- <tag> in briefs", tags: ["hook"], paths: ["missing.txt"], author: "t" })).toBe(
    "saved [repo] gotcha-heredoc-trap",
  );
  expect(await call("kb_put", { type: "lesson", title: "Global thing", body: "- applies everywhere", scope: "global" })).toBe("saved [global] lesson-global-thing");
  const search = await call("kb_search", { query: "heredoc" });
  expect(search).toMatch(/^\[repo\] gotcha-heredoc-trap · gotcha · Heredoc trap \[STALE: missing\.txt \(missing\)\]\n  /);
  expect(await call("kb_search", { query: "everywhere" })).toStartWith("[global] lesson-global-thing · lesson · Global thing");
  const get = await call("kb_get", { ids: ["gotcha-heredoc-trap", "lesson-global-thing", "zzz"] });
  expect(get).toContain("tags: hook | paths: missing.txt | updated: ");
  expect(get).toContain("\n\n---\n\n[global] lesson-global-thing");
  expect(get).toEndWith("not found: zzz");
  const map = await call("kb_map", {});
  expect(map).toStartWith("# repo repo: 1 entries, 1 stale\n\n## gotcha (1)\n- gotcha-heredoc-trap: Heredoc trap [STALE]");
  expect(map).toContain("# global: 1 entries");
  expect(await call("kb_stale", {})).toMatch(/^- gotcha-heredoc-trap · gotcha · Heredoc trap — missing\.txt \(missing\)$/);
  expect(await call("kb_delete", { ids: ["gotcha-heredoc-trap", "nope"] })).toBe("deleted [repo] gotcha-heredoc-trap\nnot found: nope");
  expect(await call("kb_stale", {})).toBe("No stale entries.");
});

test("limit applies per scope", async () => {
  for (const n of [1, 2, 3]) await call("kb_put", { type: "note", title: `Repo widget ${n}`, body: "- widget" });
  for (const n of [1, 2, 3]) await call("kb_put", { type: "note", title: `Global widget ${n}`, body: "- widget", scope: "global" });
  const out = await call("kb_search", { query: "widget", limit: 2 });
  expect(out.split("\n").filter((l) => l.startsWith("[repo]")).length).toBe(2);
  expect(out.split("\n").filter((l) => l.startsWith("[global]")).length).toBe(2);
});

test("code index tools and kb_search symbol/vocab enrichment work end to end", async () => {
  const codeSb = sandbox();
  try {
    write(
      join(codeSb.repo, "src/math.ts"),
      [
        "export function addNumbers(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
      ].join("\n"),
    );
    write(
      join(codeSb.repo, "src/app.ts"),
      [
        'import { addNumbers } from "./math";',
        "",
        "export function computeSum(): number {",
        "  const ref = addNumbers;",
        "  void ref;",
        "  return addNumbers(2, 3);",
        "}",
        "",
      ].join("\n"),
    );
    write(
      join(codeSb.repo, "README.md"),
      [
        "# Sample App",
        "",
        "## Usage Guide",
        "Call `computeSum()` to add two numbers.",
        "",
        "## Other",
        "Ignore me.",
        "",
      ].join("\n"),
    );

    await call("kb_put", {
      type: "file",
      title: "src/math.ts — addition helper",
      body: "- pure arithmetic",
      paths: ["src/math.ts"],
      repo: codeSb.repo,
    });

    const outline = await call("kb_outline", { path: "src/math.ts", repo: codeSb.repo });
    expect(outline).toContain("src/math.ts (1 defs)");
    expect(outline).toContain("kb: file-src-math-ts · src/math.ts — addition helper");
    expect(outline).toContain("L1-3 export function addNumbers(a: number, b: number): number");

    const def = await call("kb_def", { name: "addNumbers", repo: codeSb.repo });
    expect(def).toContain("src/math.ts:L1-3 function addNumbers");
    expect(def).toContain("  kb: src/math.ts — addition helper");

    const callers = await call("kb_callers", { name: "addNumbers", repo: codeSb.repo });
    expect(callers).toContain("src/app.ts:L6 addNumbers in computeSum (inferred 0.95)");
    expect(callers).toContain("text-only mentions: 3 (src/app.ts:L1, src/app.ts:L4, src/math.ts:L1)");

    const importers = await call("kb_importers", { path: "src/math.ts", repo: codeSb.repo });
    expect(importers).toContain("src/app.ts:L1 ./math -> src/math.ts");

    const section = await call("kb_section", { heading: "Usage Guide", repo: codeSb.repo });
    expect(section).toContain("README.md:L3 ## Usage Guide");
    expect(section).toContain("Call `computeSum()` to add two numbers.");
    expect(section).not.toContain("Ignore me.");

    const symOnly = await call("kb_search", { query: "computeSum", repo: codeSb.repo });
    expect(symOnly).toContain("symbols:\nsrc/app.ts:L3 function computeSum");

    const both = await call("kb_search", { query: "arithmetic addNumbers", repo: codeSb.repo });
    expect(both).toContain("[repo] file-src-math-ts");
    expect(both).toContain("symbols:\nsrc/math.ts:L1 function addNumbers");

    const miss = await call("kb_search", { query: "arithm comput", repo: codeSb.repo });
    expect(miss).toContain("no hits; closest index words:");
    expect(miss).toContain("compute");
    expect(miss).toContain("arithmetic");

    // Fix 3: normRepoPath normalizes inside-repo paths and rejects paths escaping root
    const normOutline = await call("kb_outline", { path: "./src/../src/math.ts", repo: codeSb.repo });
    expect(normOutline).toContain("src/math.ts (1 defs)");
    expect(await call("kb_outline", { path: "../outside.ts", repo: codeSb.repo })).toBe("path outside repo");
    expect(await call("kb_importers", { path: "../outside.ts", repo: codeSb.repo })).toBe("path outside repo");
    expect(await call("kb_imports", { path: "../outside.ts", repo: codeSb.repo })).toBe("path outside repo");

    // Fix 5: stop words / short non-identifier tokens are ignored; path filter restricts symbol hits
    write(
      join(codeSb.repo, "src/short.ts"),
      [
        "export function the(): void {}",
        "export function go(): void {}",
        "export function _x(): void {}",
        "",
      ].join("\n"),
    );
    const stopSearch = await call("kb_search", { query: "the go", repo: codeSb.repo });
    expect(stopSearch).not.toContain("symbols:");
    const underSymSearch = await call("kb_search", { query: "_x", repo: codeSb.repo });
    expect(underSymSearch).toContain("symbols:\nsrc/short.ts:L3 function _x");
    const pathFiltered = await call("kb_search", { query: "computeSum", path: "src/math.ts", repo: codeSb.repo });
    expect(pathFiltered).not.toContain("src/app.ts");
    const pathMatched = await call("kb_search", { query: "addNumbers", path: "src/math.ts", repo: codeSb.repo });
    expect(pathMatched).toContain("symbols:\nsrc/math.ts:L1 function addNumbers");

    // Fix 1: $effect identifier boundaries and 10-location cap in textOnlyMentions
    const effectLines = Array.from({ length: 12 }, (_, i) => `const ref${i} = $effect;`);
    write(
      join(codeSb.repo, "src/svelte_like.ts"),
      [
        "export function $effect(): void {}",
        "const notMatch1 = my$effect;",
        "const notMatch2 = $effect2;",
        ...effectLines,
        "",
      ].join("\n"),
    );
    const effectCallers = await call("kb_callers", { name: "$effect", repo: codeSb.repo });
    expect(effectCallers).toContain("text-only mentions: 13 (");
    const listed = effectCallers.match(/\(([^)]+)\)/)?.[1].split(", ") ?? [];
    expect(listed.length).toBe(10);
  } finally {
    rmSync(join(codeSb.repo, ".."), { recursive: true, force: true });
  }
});

test("kb_feedback flags a wrong entry, lists dead ends in kb_map and rejects bad input", async () => {
  await call("kb_put", { type: "gotcha", title: "Feedback target", body: "- claim" });
  expect(await call("kb_feedback", { outcome: "wrong", id: "gotcha-feedback-target", note: "outdated" })).toBe("recorded [repo] wrong gotcha-feedback-target");
  expect(await call("kb_feedback", { outcome: "dead_end", query: "payment retries", note: "not documented" })).toBe('recorded [repo] dead_end "payment retries"');
  const map = await call("kb_map", { scope: "repo" });
  expect(map).toContain("- gotcha-feedback-target: Feedback target [NEEDS CHECK]");
  expect(map).toContain('## known dead ends (1)\n- "payment retries": not documented');
  expect(await call("kb_search", { query: "claim" })).toContain("[NEEDS CHECK]");
  expect(await call("kb_feedback", { outcome: "wrong", query: "no id" })).toContain("error: ");
  await call("kb_put", { type: "gotcha", title: "Feedback target", body: "- corrected claim" });
  expect(await call("kb_map", { scope: "repo" })).not.toContain("NEEDS CHECK");
});
