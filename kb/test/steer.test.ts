import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { handle, bashTargets, contextOutput, MAX_PER_AGENT, words } from "../../hooks/kb-steer.ts";
import { codeIndexFor } from "../src/code/index.ts";
import { KbStore } from "../src/store.ts";
import { sandbox, write } from "./helpers.ts";

let sb: ReturnType<typeof sandbox>;
let dir: string;
const saved: Record<string, string | undefined> = {};

/** A TS file well over the size threshold with a few defs. */
function bigFile(n = 40): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(`export function fn${i}(a: number): number {`, `  // padding to make the file large enough for the hook ${"x".repeat(60)}`, `  return a + ${i};`, "}", "");
  }
  return lines.join("\n");
}

beforeEach(async () => {
  sb = sandbox();
  dir = join(sb.home, "steer-state");
  for (const k of ["KB_HOME", "KB_GLOBAL_DIR"]) saved[k] = process.env[k];
  Object.assign(process.env, sb.env);
  write(join(sb.repo, "src/big.ts"), bigFile());
  for (let i = 0; i < 7; i++) write(join(sb.repo, `src/m${i}.ts`), bigFile(30));
  write(join(sb.repo, "src/tiny.ts"), "export const a = 1;\n");
  write(join(sb.repo, "notes.txt"), "x".repeat(5000));
  const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
  await codeIndexFor(store); // builds .kb/index.db
  store.close();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const read = (file: string, extra: object = {}, more: object = {}) => ({
  hook_event_name: "PreToolUse",
  session_id: "s1",
  tool_name: "Read",
  tool_input: { file_path: join(sb.repo, file), ...extra },
  ...more,
});

describe("kb-steer", () => {
  test("first Read of an indexed file injects the outline, the second does not", async () => {
    const out = await handle(read("src/big.ts"), dir);
    expect(out).toContain("kb-steer: src/big.ts is in the code index");
    expect(out).toContain("fn0");
    expect(await handle(read("src/big.ts"), dir)).toBeNull();
  });

  test("ranged Read, tiny files and non-indexed files are left alone", async () => {
    expect(await handle(read("src/big.ts", { offset: 1, limit: 20 }), dir)).toBeNull();
    expect(await handle(read("src/tiny.ts"), dir)).toBeNull();
    expect(await handle(read("notes.txt"), dir)).toBeNull();
  });

  test("capped per session and agent; a subagent has its own budget", async () => {
    for (let i = 0; i < MAX_PER_AGENT; i++) expect(await handle(read(`src/m${i}.ts`), dir)).not.toBeNull();
    expect(await handle(read("src/m5.ts"), dir)).toBeNull();
    expect(await handle(read("src/m5.ts", {}, { agent_id: "sub-1" }), dir)).not.toBeNull();
  });

  test("SessionStart (compact) resets what was shown", async () => {
    await handle(read("src/big.ts"), dir);
    await handle({ hook_event_name: "SessionStart", session_id: "s1" }, dir);
    expect(await handle(read("src/big.ts"), dir)).not.toBeNull();
  });

  test("no index yet: stays silent and does not build one", async () => {
    const other = sandbox();
    write(join(other.repo, "src/big.ts"), bigFile());
    Object.assign(process.env, other.env);
    expect(await handle({ ...read("src/big.ts"), tool_input: { file_path: join(other.repo, "src/big.ts") } }, dir)).toBeNull();
  });

  test("Grep on a file and simple Bash readers are covered; pipes and substitutions are not", async () => {
    const g = await handle({ hook_event_name: "PreToolUse", session_id: "s2", tool_name: "Grep", tool_input: { pattern: "fn1", path: join(sb.repo, "src/big.ts") } }, dir);
    expect(g).toContain("src/big.ts");
    const b = await handle({ hook_event_name: "PreToolUse", session_id: "s3", cwd: sb.repo, tool_name: "Bash", tool_input: { command: "rg fn1 src/big.ts" } }, dir);
    expect(b).toContain("src/big.ts");
    expect(bashTargets("cat src/big.ts | head", sb.repo)).toEqual([]);
    expect(bashTargets("cat $(ls)", sb.repo)).toEqual([]);
    expect(bashTargets("sed -i s/a/b/ src/big.ts", sb.repo)).toEqual([]);
  });

  test("bad input never throws", async () => {
    expect(await handle({}, dir)).toBeNull();
    expect(await handle({ hook_event_name: "PreToolUse", session_id: "../x", tool_name: "Read" }, dir)).toBeNull();
  });

  test("output shape and word splitting", () => {
    expect(JSON.parse(contextOutput("hi")).hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", additionalContext: "hi" });
    expect(words(`rg "a b" 'c d' e`)).toEqual(["rg", "a b", "c d", "e"]);
  });
});
