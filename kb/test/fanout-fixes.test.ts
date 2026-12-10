import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AttemptInfo, type Spec, fanoutSchema, runFanout } from "../src/workers/fanout.ts";
import { tmp } from "./helpers.ts";

/** Fake worker binary matching the existing fanout test harness, with optional delay/concurrency logging. */
function fakeBin(dir: string, name: string, reply: "agy" | "claude"): string {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, `${name}.js`);
  const wrap =
    reply === "agy"
      ? `console.log(JSON.stringify({conversation_id:"c",status:"SUCCESS",response:out,usage:{input_tokens:10,output_tokens:5}}))`
      : `console.log(JSON.stringify({type:"result",is_error:false,result:out,session_id:"s",usage:{input_tokens:10,output_tokens:5}}))`;
  writeFileSync(
    script,
    `const fs=require("fs");const d=${JSON.stringify(dir)};
const a=process.argv.slice(2);
if(a[0]==="--version"){console.log("1");process.exit(0)}
(async()=>{
fs.appendFileSync(d+"/calls.log","call\\n");
fs.appendFileSync(d+"/inflight.log","+\\n");
let delay=0;try{delay=Number(fs.readFileSync(d+"/delay.txt","utf8").trim())||0}catch{}
if(delay>0)await new Promise(r=>setTimeout(r,delay));
const pIdx=a.indexOf("-p");
const prompt=pIdx>=0?a[pIdx+1]:a.join("\\n");
const m1=[...prompt.matchAll(/^FILE: (\\S+) (\\d+)$/gm)];
const files=(m1.length?m1:[...prompt.matchAll(/^- (\\S+) \\((\\d+) lines\\)$/gm)]).map(m=>[m[1],+m[2]]);
let mode="ok";try{mode=fs.readFileSync(d+"/mode.txt","utf8").trim()}catch{}
let out;
if(fs.existsSync(d+"/response.json")){
  out=fs.readFileSync(d+"/response.json","utf8");
}else{
  const cov={},items=[];
  for(const [p,n] of files){
    cov[p]=n;
    items.push({sourceFile:p,name:"item-"+p});
  }
  out=JSON.stringify({coverage:cov,items});
}
fs.appendFileSync(d+"/inflight.log","-\\n");
if(mode==="fail"){process.stdout.write("boom");process.exit(1)}
${wrap}
})();
`,
  );
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nexec bun "${script}" "$@"\n`, { mode: 0o755 });
  return bin;
}

let root: string;
let home: string;
let agyDir: string;
let claudeDir: string;

const spec = (version = "1"): Spec => ({
  id: "t-fixes",
  version,
  schema: fanoutSchema(),
  prompt: (files) => files.map((x) => `FILE: ${x.path} ${x.lines}\n${x.content}`).join("\n"),
});

const setResponse = (dir: string, payload: unknown) =>
  writeFileSync(join(dir, "response.json"), JSON.stringify(payload));
const setDelay = (dir: string, ms: number) => writeFileSync(join(dir, "delay.txt"), String(ms));
const calls = (dir: string) =>
  existsSync(join(dir, "calls.log"))
    ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).length
    : 0;
const maxInflight = (dir: string) => {
  if (!existsSync(join(dir, "inflight.log"))) return 0;
  let cur = 0;
  let max = 0;
  for (const line of readFileSync(join(dir, "inflight.log"), "utf8").split("\n")) {
    if (line === "+") {
      cur++;
      if (cur > max) max = cur;
    } else if (line === "-") {
      cur--;
    }
  }
  return max;
};

function mkFiles(paths: string[], lines = 4): string[] {
  const body = `${Array.from({ length: lines }, (_, j) => `l${j}`).join("\n")}\n`;
  for (const p of paths) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), body);
  }
  return paths;
}

const args = (files: string[], extra: object = {}) => ({
  spec: spec(),
  files,
  root,
  chain: ["agy", "claude"],
  ...extra,
});

beforeEach(() => {
  const base = tmp("fanout-fixes-");
  root = join(base, "root");
  home = join(base, "home");
  mkdirSync(root, { recursive: true });
  agyDir = join(base, "agy");
  claudeDir = join(base, "claude");
  process.env.KB_HOME = home;
  process.env.AGY_BIN = fakeBin(agyDir, "agy", "agy");
  process.env.CLAUDE_BIN = fakeBin(claudeDir, "claude", "claude");
});

describe("fanout fixes", () => {
  test("1. items with coverage 0, false, or negative retry once then become partial (kept, uncached)", async () => {
    const files = mkFiles(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);

    // First: retry succeeds on second provider -> ok
    setResponse(agyDir, {
      coverage: { [files[0]]: 0, [files[1]]: false, [files[2]]: -2, [files[3]]: 4 },
      items: files.map((p) => ({ sourceFile: p, name: `item-${p}` })),
    });
    const attemptsOk: AttemptInfo[] = [];
    const rOk = await runFanout(args(files, { onAttempt: (a: AttemptInfo) => attemptsOk.push(a) }));
    expect(attemptsOk.map((a) => [a.provider, a.status])).toEqual([
      ["agy", "invalid"],
      ["claude", "ok"],
    ]);
    expect(rOk.chunks).toEqual({ n: 1, ok: 1, failed: 0, retried: 1 });
    expect(rOk.perFile.every((p) => p.status === "ok")).toBe(true);

    // Reset cache/home for second check: retry ALSO returns 0 / false / negative -> partial (not unread), kept, uncached
    const base2 = tmp("fanout-fixes-partial-");
    process.env.KB_HOME = join(base2, "home");
    const payload = {
      coverage: { [files[0]]: 0, [files[1]]: false, [files[2]]: -3, [files[3]]: 4 },
      items: files.map((p) => ({ sourceFile: p, name: `item-${p}` })),
    };
    setResponse(agyDir, payload);
    setResponse(claudeDir, payload);
    const attemptsPartial: AttemptInfo[] = [];
    const rPartial = await runFanout(args(files, { onAttempt: (a: AttemptInfo) => attemptsPartial.push(a) }));
    expect(attemptsPartial.map((a) => [a.provider, a.status])).toEqual([
      ["agy", "invalid"],
      ["claude", "ok"],
    ]);
    expect(rPartial.perFile).toEqual([
      { path: files[0], status: "partial" },
      { path: files[1], status: "partial" },
      { path: files[2], status: "partial" },
      { path: files[3], status: "ok" },
    ]);
    expect(rPartial.items.map((i) => i.sourceFile)).toEqual(files);
    expect(rPartial.runDir).toBeDefined();

    // Next run: only files[3] was cached; partial files are re-extracted
    rmSync(join(agyDir, "response.json"));
    rmSync(join(claudeDir, "response.json"));
    const rNext = await runFanout(args(files));
    expect(rNext.perFile).toEqual([
      { path: files[0], status: "ok" },
      { path: files[1], status: "ok" },
      { path: files[2], status: "ok" },
      { path: files[3], status: "cached" },
    ]);
  });

  test("1b. coverage 0 without items is unread and does not retry", async () => {
    const files = mkFiles(["src/a.ts", "src/b.ts"]);
    setResponse(agyDir, {
      coverage: { [files[0]]: 4, [files[1]]: 0 },
      items: [{ sourceFile: files[0], name: "item-a" }],
    });
    const attempts: AttemptInfo[] = [];
    const r = await runFanout(args(files, { onAttempt: (a: AttemptInfo) => attempts.push(a) }));
    expect(attempts.map((a) => [a.provider, a.status])).toEqual([["agy", "ok"]]);
    expect(r.perFile).toEqual([
      { path: files[0], status: "ok" },
      { path: files[1], status: "unread" },
    ]);
    expect(r.items.map((i) => i.sourceFile)).toEqual([files[0]]);
  });

  test("2. path resolver normalizes chunk paths and prefers exact normalized match over basename/suffix", async () => {
    const files = mkFiles(["./a.ts", "sub/a.ts"]);
    setResponse(agyDir, {
      coverage: { "a.ts": 4, "sub/a.ts": 4 },
      items: [
        { sourceFile: "a.ts", name: "root-a" },
        { sourceFile: "sub/a.ts", name: "sub-a" },
      ],
    });
    const r = await runFanout(args(files));
    expect(r.perFile).toEqual([
      { path: "./a.ts", status: "ok" },
      { path: "sub/a.ts", status: "ok" },
    ]);
    expect(r.items).toEqual([
      { sourceFile: "./a.ts", name: "root-a" },
      { sourceFile: "sub/a.ts", name: "sub-a" },
    ]);
    expect(r.runDir).toBeUndefined();
  });

  test("3. non-empty chunk with zero known coverage files is invalid, retries, and counts toward abort", async () => {
    const files = mkFiles(["src/a.ts", "src/b.ts", "src/c.ts"]);

    // Single chunk: unknown coverage triggers retry on claude, which succeeds
    setResponse(agyDir, { coverage: { "nonexistent.ts": 4 }, items: [] });
    const attempts: AttemptInfo[] = [];
    const rRetry = await runFanout(args([files[0]], { onAttempt: (a: AttemptInfo) => attempts.push(a) }));
    expect(attempts.map((a) => [a.provider, a.status])).toEqual([
      ["agy", "invalid"],
      ["claude", "ok"],
    ]);
    expect(rRetry.chunks).toEqual({ n: 1, ok: 1, failed: 0, retried: 1 });
    expect(rRetry.perFile).toEqual([{ path: files[0], status: "ok" }]);

    // Both providers return zero known coverage files across > half of chunks -> abort (fresh cache)
    process.env.KB_HOME = join(tmp("fanout-fixes-abort-"), "home");
    setResponse(agyDir, { coverage: {}, items: [] });
    setResponse(claudeDir, { coverage: { "other/file.ts": 4 }, items: [] });
    const rAbort = await runFanout(args(files, { chunkOpts: { maxFiles: 1 } }));
    expect(rAbort.aborted).toBeDefined();
    expect(rAbort.items).toEqual([]);
    expect(rAbort.chunks).toMatchObject({ n: 3, ok: 0, failed: 3 });
  });

  test("4. clamps concurrency to integer >= 1 and defaults non-finite to 3", async () => {
    const files = mkFiles(["src/1.ts", "src/2.ts", "src/3.ts", "src/4.ts", "src/5.ts"]);
    setDelay(agyDir, 40);

    // 0 -> clamped to 1 (no deadlock, max in-flight 1)
    const r0 = await runFanout(args(files.slice(0, 3), { concurrency: 0, chunkOpts: { maxFiles: 1 } }));
    expect(r0.chunks.ok).toBe(3);
    expect(maxInflight(agyDir)).toBe(1);

    // Negative -> clamped to 1
    rmSync(join(agyDir, "inflight.log"));
    const rNeg = await runFanout(
      args(files.slice(0, 3), { concurrency: -5, spec: spec("neg"), chunkOpts: { maxFiles: 1 } }),
    );
    expect(rNeg.chunks.ok).toBe(3);
    expect(maxInflight(agyDir)).toBe(1);

    // Fractional -> floored integer (2.7 -> 2)
    rmSync(join(agyDir, "inflight.log"));
    const rFrac = await runFanout(
      args(files.slice(0, 4), { concurrency: 2.7, spec: spec("frac"), chunkOpts: { maxFiles: 1 } }),
    );
    expect(rFrac.chunks.ok).toBe(4);
    expect(maxInflight(agyDir)).toBeLessThanOrEqual(2);

    // Non-finite (NaN / Infinity) -> default 3 (no deadlock, max in-flight <= 3)
    rmSync(join(agyDir, "inflight.log"));
    const rNaN = await runFanout(args(files, { concurrency: Number.NaN, spec: spec("nan"), chunkOpts: { maxFiles: 1 } }));
    expect(rNaN.chunks.ok).toBe(5);
    expect(maxInflight(agyDir)).toBeLessThanOrEqual(3);

    rmSync(join(agyDir, "inflight.log"));
    const rInf = await runFanout(
      args(files, { concurrency: Number.POSITIVE_INFINITY, spec: spec("inf"), chunkOpts: { maxFiles: 1 } }),
    );
    expect(rInf.chunks.ok).toBe(5);
    expect(maxInflight(agyDir)).toBeLessThanOrEqual(3);
    expect(calls(agyDir)).toBeGreaterThanOrEqual(20);
  });
});
