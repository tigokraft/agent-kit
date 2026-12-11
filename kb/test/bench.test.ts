import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { GREP_LINE_CAP, baselineTokens, disciplinedTokens, formatReport, grep, readWhole, runTask, summarize, tokens, type Task } from "../src/bench.ts";
import { codeIndexFor } from "../src/code/index.ts";
import { KbStore } from "../src/store.ts";
import { sandbox, write } from "./helpers.ts";

let sb: ReturnType<typeof sandbox>;

beforeEach(async () => {
  sb = sandbox();
  Object.assign(process.env, sb.env);
  const filler = Array.from({ length: 300 }, (_, i) => `// filler line number ${i} to make the file large`).join("\n");
  write(join(sb.repo, "src/lib.ts"), `${filler}\nexport function target(a: number): number {\n  return a + 1;\n}\n${filler}\n`);
  write(join(sb.repo, "src/use.ts"), `import { target } from "./lib";\nexport const x = target(1);\n`);
  const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
  await codeIndexFor(store);
  store.close();
});

const task = (over: Partial<Task>): Task => ({ id: "t", repo: sb.repo, kind: "def", target: "target", expect: ["src/lib.ts"], question: "?", ...over });

describe("bench", () => {
  test("tokens and grep caps", () => {
    expect(tokens("abcdefgh")).toBe(2);
    write(join(sb.repo, "many.ts"), Array.from({ length: GREP_LINE_CAP + 50 }, () => "needle").join("\n"));
    expect(grep(sb.repo, ["needle"]).text.split("\n")).toHaveLength(GREP_LINE_CAP);
    expect(readWhole(sb.repo, "many.ts").split("\n").length).toBeLessThanOrEqual(2000);
  });

  test("def: v2 reads far fewer tokens than reading the file, and a ranged agent sits in between", async () => {
    const r = await runTask(task({}));
    expect(r.ok).toBe(true);
    expect(r.v2).toBeLessThan(r.disciplined);
    expect(r.disciplined).toBeLessThan(r.baseline);
    expect(r.reduction).toBeGreaterThan(0.8);
  });

  test("a v2 answer that misses the expected facts is charged as baseline + v2", async () => {
    const r = await runTask(task({ expect: ["does-not-exist.ts"] }));
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(["does-not-exist.ts"]);
    expect(r.charged).toBe(r.baseline + r.v2);
    expect(r.reduction).toBeLessThan(0);
  });

  test("callers and importers find the user file; summary math and report", async () => {
    const c = await runTask(task({ id: "c", kind: "callers", expect: ["src/use.ts"] }));
    const i = await runTask(task({ id: "i", kind: "importers", target: "src/lib.ts", expect: ["src/use.ts"] }));
    expect(c.ok && i.ok).toBe(true);
    expect(baselineTokens(sb.repo, task({ kind: "importers", target: "src/lib.ts" }))).toBeGreaterThan(disciplinedTokens(sb.repo, task({ kind: "importers", target: "src/lib.ts" })));
    const s = summarize([c, i]);
    expect(s.failures).toBe(0);
    expect(s.meanReduction).toBeCloseTo((c.reduction + i.reduction) / 2, 6);
    expect(formatReport(s)).toContain("aggregate");
  });
});
