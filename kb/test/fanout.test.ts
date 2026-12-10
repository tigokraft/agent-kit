import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AttemptInfo, type Spec, fanoutSchema, planChunks, runFanout } from "../src/workers/fanout.ts";
import { tmp } from "./helpers.ts";

const f = (path: string, lines: number) => ({ path, lines });

describe("planChunks", () => {
  test("respects maxFiles and maxLines", () => {
    const files = Array.from({ length: 50 }, (_, i) => f(`a/f${String(i).padStart(2, "0")}.ts`, 10));
    expect(planChunks(files).map((x) => x.length)).toEqual([22, 22, 6]);
    const big = Array.from({ length: 10 }, (_, i) => f(`a/g${i}.ts`, 1500));
    expect(planChunks(big).map((x) => x.length)).toEqual([4, 4, 2]);
  });
  test("solo over 2000 lines", () => {
    const c = planChunks([f("a/1.ts", 5), f("a/2.ts", 2001), f("a/3.ts", 5)]);
    expect(c.map((x) => x.map((y) => y.path))).toEqual([["a/1.ts"], ["a/2.ts"], ["a/3.ts"]]);
  });
  test("groups same directory, deterministic", () => {
    const files = [f("b/x.ts", 1), f("a/y.ts", 1), f("b/a.ts", 1), f("a/b.ts", 1)];
    const c = planChunks(files, { maxFiles: 2 });
    expect(c.map((x) => x.map((y) => y.path))).toEqual([
      ["a/b.ts", "a/y.ts"],
      ["b/a.ts", "b/x.ts"],
    ]);
    expect(planChunks([...files].reverse(), { maxFiles: 2 })).toEqual(c);
  });
});

/** Fake worker binary: reads "FILE: path N" lines from the prompt; behaviour from mode.txt next to it. */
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
fs.appendFileSync(d+"/calls.log","call\\n");
const prompt=a.join("\\n");
const files=[...prompt.matchAll(/^FILE: (\\S+) (\\d+)$/gm)].map(m=>[m[1],+m[2]]);
let mode="ok";try{mode=fs.readFileSync(d+"/mode.txt","utf8").trim()}catch{}
const cov={},items=[];
for(const [p,n] of files){
  cov[p]=n;
  if(mode==="partial")cov[p]=Math.floor(n/2);
  if(mode==="unread:"+p)cov[p]=0;
  items.push({sourceFile:p,name:"item-"+p});
}
let out=JSON.stringify({coverage:cov,items});
if(mode==="garbage")out="not json at all";
if(mode==="fail"){process.stdout.write("boom");process.exit(1)}
${wrap}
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
  id: "t",
  version,
  schema: fanoutSchema(),
  prompt: (files) => files.map((x) => `FILE: ${x.path} ${x.lines}\n${x.content}`).join("\n"),
});
const setMode = (dir: string, m: string) => writeFileSync(join(dir, "mode.txt"), m);
const calls = (dir: string) =>
  existsSync(join(dir, "calls.log"))
    ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).length
    : 0;

function mkFiles(n: number, lines = 4): string[] {
  const out: string[] = [];
  mkdirSync(join(root, "src"), { recursive: true });
  for (let i = 0; i < n; i++) {
    const p = `src/f${i}.ts`;
    writeFileSync(join(root, p), `${Array.from({ length: lines }, (_, j) => `l${j}`).join("\n")}\n`);
    out.push(p);
  }
  return out;
}

beforeEach(() => {
  const base = tmp("fanout-");
  root = join(base, "root");
  home = join(base, "home");
  mkdirSync(root, { recursive: true });
  agyDir = join(base, "agy");
  claudeDir = join(base, "claude");
  process.env.KB_HOME = home;
  process.env.AGY_BIN = fakeBin(agyDir, "agy", "agy");
  process.env.CLAUDE_BIN = fakeBin(claudeDir, "claude", "claude");
});

const args = (files: string[], extra: object = {}) => ({
  spec: spec(),
  files,
  root,
  chain: ["agy", "claude"],
  ...extra,
});

describe("runFanout", () => {
  test("happy path, cache hit, version bump", async () => {
    const files = mkFiles(3);
    const r = await runFanout(args(files));
    expect(r.aborted).toBeUndefined();
    expect(r.items.map((i) => i.sourceFile)).toEqual(files);
    expect(r.perFile.every((p) => p.status === "ok")).toBe(true);
    expect(r.chunks).toEqual({ n: 1, ok: 1, failed: 0, retried: 0 });
    expect(r.tokens).toEqual({ input: 10, output: 5 });
    expect(calls(agyDir)).toBe(1);
    const r2 = await runFanout(args(files));
    expect(r2.perFile.every((p) => p.status === "cached")).toBe(true);
    expect(r2.items.length).toBe(3);
    expect(calls(agyDir)).toBe(1);
    const r3 = await runFanout({ ...args(files), spec: spec("2") });
    expect(r3.perFile.every((p) => p.status === "ok")).toBe(true);
    expect(calls(agyDir)).toBe(2);
  });

  test("partial coverage keeps items, is re-sent next run", async () => {
    const files = mkFiles(2);
    setMode(agyDir, "partial");
    const r = await runFanout(args(files));
    expect(r.perFile.map((p) => p.status)).toEqual(["partial", "partial"]);
    expect(r.items.length).toBe(2);
    setMode(agyDir, "ok");
    const r2 = await runFanout(args(files));
    expect(calls(agyDir)).toBe(2);
    expect(r2.perFile.map((p) => p.status)).toEqual(["ok", "ok"]);
  });

  test("unread file items are dropped", async () => {
    const files = mkFiles(2);
    setMode(agyDir, `unread:${files[1]}`);
    const r = await runFanout(args(files));
    expect(r.perFile).toEqual([
      { path: files[0], status: "ok" },
      { path: files[1], status: "unread" },
    ]);
    expect(r.items.map((i) => i.sourceFile)).toEqual([files[0]]);
  });

  test("retries once on next provider after invalid JSON", async () => {
    const files = mkFiles(2);
    setMode(agyDir, "garbage");
    const attempts: AttemptInfo[] = [];
    const r = await runFanout(args(files, { onAttempt: (a: AttemptInfo) => attempts.push(a) }));
    expect(r.aborted).toBeUndefined();
    expect(r.chunks).toEqual({ n: 1, ok: 1, failed: 0, retried: 1 });
    expect(attempts.map((a) => a.provider)).toEqual(["agy", "claude"]);
    expect(attempts[1].status).toBe("ok");
    expect(calls(claudeDir)).toBe(1);
  });

  test("aborts when more than half of chunks fail", async () => {
    const files = mkFiles(3);
    setMode(agyDir, "fail");
    setMode(claudeDir, "fail");
    const r = await runFanout(args(files, { chunkOpts: { maxFiles: 1 } }));
    expect(r.aborted).toBeDefined();
    expect(r.items).toEqual([]);
    expect(r.chunks).toMatchObject({ n: 3, ok: 0, failed: 3 });
    expect(existsSync(join(home, "cache"))).toBe(false);
  });

  test("run dir removed on success", async () => {
    await runFanout(args(mkFiles(2)));
    const d = join(home, "tmp", "fanout");
    expect(existsSync(d) ? readdirSync(d) : []).toEqual([]);
  });
});
