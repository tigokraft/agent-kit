import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { bootstrap } from "../src/ops.ts";
import { KbStore } from "../src/store.ts";
import { validateWithFallback } from "../src/workers/fanout.ts";
import { mockAgy, sandbox, write } from "./helpers.ts";

describe("store: machine rewrite drops verified", () => {
  test("changed body by a machine source drops confidence and verified; human or unchanged keeps", () => {
    const sb = sandbox();
    const s = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    s.put({ type: "note", id: "n1", title: "T", body: "- a", source: "agy-summary", confidence: "inferred", verified: "2026-01-01" });
    const same = s.put({ type: "note", id: "n1", title: "T", body: "- a", source: "agy-summary" });
    expect(same.verified).toBe("2026-01-01");
    const human = s.put({ type: "note", id: "n1", title: "T", body: "- b" });
    expect(human.verified).toBe("2026-01-01");
    const machine = s.put({ type: "note", id: "n1", title: "T", body: "- c", source: "agy-summary" });
    expect(machine.confidence).toBeUndefined();
    expect(machine.verified).toBeUndefined();
    const explicit = s.put({ type: "note", id: "n1", title: "T", body: "- d", source: "agy-summary", verified: "2026-02-02" });
    expect(explicit.verified).toBe("2026-02-02");
  });
});

describe("validateWithFallback", () => {
  const chunk = [{ path: "a.ts", lines: 10, content: "" }];
  const base = { status: "ok" as const, provider: "x", model: "m", tokens: { input: 0, output: 0 }, durationS: 0 };
  test("falls back to JSON in text when structured data covers no chunk file", () => {
    const text = JSON.stringify({ coverage: { "a.ts": 10 }, items: [{ sourceFile: "a.ts", name: "n" }] });
    const v = validateWithFallback({ ...base, data: { coverage: {}, items: [] }, text } as any, chunk, "/nowhere");
    expect(v?.coverage.get("a.ts")).toBe(10);
  });
  test("returns null when neither data nor text cover a chunk file", () => {
    const v = validateWithFallback({ ...base, data: { coverage: {}, items: [{ sourceFile: "a.ts", name: "n" }] }, text: "nope" } as any, chunk, "/nowhere");
    expect(v).toBeNull();
  });
});

describe("refresh skips map-repo when nothing changed", () => {
  let sb: ReturnType<typeof sandbox>;
  let agy: ReturnType<typeof mockAgy>;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    sb = sandbox();
    agy = mockAgy(join(sb.home, "mock"), {
      status: "SUCCESS",
      response: "",
      structured_output: { title: "r: t", tags: ["a"], body: "## Purpose\n- x" },
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    for (const [k, v] of Object.entries({ ...sb.env, AGY_BIN: agy.bin })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
  test("no summaries, no removals, map exists: no agy call; --force still writes it", async () => {
    write(join(sb.repo, "a.ts"), "a\n");
    spawnSync("git", ["add", "-A"], { cwd: sb.repo });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "chore: x"], { cwd: sb.repo });
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    store.put({ type: "file", title: "a.ts — a", body: "- a", paths: ["a.ts"] });
    await bootstrap({ repo: sb.repo, refresh: true }); // no map-repo yet: written
    expect(agy.calls().length).toBe(1);
    expect(store.get(["map-repo"]).found.length).toBe(1);
    await bootstrap({ repo: sb.repo, refresh: true }); // unchanged: skipped
    expect(agy.calls().length).toBe(1);
    await bootstrap({ repo: sb.repo, refresh: true, force: true, concurrency: 1 });
    expect(agy.calls().length).toBeGreaterThan(1);
  });
});
