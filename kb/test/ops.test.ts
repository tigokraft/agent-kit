import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyJson } from "../src/agy.ts";
import { run } from "../src/cli.ts";
import { bootstrap, condense, extract, filesToSummarize, listSourceFiles, readTranscript, sync } from "../src/ops.ts";
import { KbStore } from "../src/store.ts";
import { readRuns } from "../src/workers/runs.ts";
import { mockAgy, sandbox, tmp, write } from "./helpers.ts";

const ok = (structured_output: object) => ({ conversation_id: "c1", status: "SUCCESS", response: "", structured_output, usage: { input_tokens: 100, output_tokens: 20 } });

let sb: ReturnType<typeof sandbox>;
let agy: ReturnType<typeof mockAgy>;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  sb = sandbox();
  agy = mockAgy(join(sb.home, "mock"), ok({}));
  for (const [k, v] of Object.entries({ ...sb.env, AGY_BIN: agy.bin })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

const commit = (repo: string) => {
  spawnSync("git", ["add", "-A"], { cwd: repo });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "chore: x"], { cwd: repo });
};

describe("agyJson", () => {
  test("puts all flags before -p and returns structured_output + tokens", async () => {
    const r = await agyJson<{ a: number }>("hello", { type: "object" }, { model: "m1", timeoutS: 5 });
    expect(r.tokens).toEqual({ input: 100, output: 20 });
    const argv = agy.calls()[0];
    expect(argv.slice(0, 2)).toEqual(["--model", "m1"]);
    expect(argv.indexOf("-p")).toBeGreaterThan(argv.indexOf("--output-format"));
    expect(argv.at(-2)).toBe("-p");
    expect(argv.at(-1)).toBe("hello");
    expect(argv).toContain("--json-schema");
  });

  test("throws on non-SUCCESS status like the old kb", async () => {
    agy.respond({ status: "ERROR", response: '{"entries":[]}' });
    await expect(agyJson("x", {})).rejects.toThrow('agy ERROR: {"entries":[]}');
  });

  test("falls back to JSON in the response when structured_output is missing", async () => {
    agy.respond({ status: "SUCCESS", response: 'Here it is:\n```json\n{"a": 1}\n```', usage: { input_tokens: 1, output_tokens: 2 } });
    expect((await agyJson<{ a: number }>("x", {})).data).toEqual({ a: 1 });
    agy.respond({ status: "SUCCESS", response: '{"a": 2}' });
    expect((await agyJson<{ a: number }>("x", {})).data).toEqual({ a: 2 });
  });

  test("SUCCESS without structured_output says what agy returned", async () => {
    agy.respond({ conversation_id: "c9", status: "SUCCESS", response: "", denied_actions: [{ display_name: "Run command" }], plan: "step 1" });
    const e = (await agyJson("x", {}).catch((e) => e)) as Error;
    expect(e.message).toStartWith("agy SUCCESS without structured_output: conversation c9; denied Run command; response \"\"");
    expect(e.message).toContain('other {"denied_actions":[{"display_name":"Run command"}],"plan":"step 1"}');
  });

  test("throws on unparseable output", async () => {
    agy.respond("not json");
    await expect(agyJson("x", {})).rejects.toThrow(/^agy exit 0: not json/);
  });
});

/** Fake worker binary. Summarizes every "- path (N lines)" file of the prompt; mode.txt next to it picks the behaviour. */
function fakeBin(dir: string, name: string, kind: "agy" | "claude"): { bin: string; calls: () => number; prompts: () => string[]; mode: (m: string) => void; respond: (o: object) => void } {
  mkdirSync(dir, { recursive: true });
  const wrap =
    kind === "agy"
      ? `console.log(JSON.stringify({conversation_id:"c",status:"SUCCESS",response:out,usage:{input_tokens:10,output_tokens:5}}))`
      : `console.log(JSON.stringify({type:"result",is_error:false,result:out,session_id:"s",usage:{input_tokens:10,output_tokens:5}}))`;
  const script = join(dir, `${name}.js`);
  writeFileSync(
    script,
    `const fs=require("fs");const d=${JSON.stringify(dir)};
const a=process.argv.slice(2);
if(a[0]==="--version"){console.log("1");process.exit(0)}
fs.appendFileSync(d+"/calls.log","call\\n");
const pIdx=a.indexOf("-p");
const prompt=pIdx>=0?a[pIdx+1]:a.join("\\n");
fs.appendFileSync(d+"/prompts.log",JSON.stringify(prompt)+"\\n");
let mode="ok";try{mode=fs.readFileSync(d+"/mode.txt","utf8").trim()}catch{}
if(mode==="quota")process.exit(1);
if(mode==="fail"){process.stdout.write("boom");process.exit(1)}
let out;
if(fs.existsSync(d+"/response.json")){out=fs.readFileSync(d+"/response.json","utf8")}
else if(prompt.includes("Write the overview entry")){out=JSON.stringify({title:"demo: a demo",tags:["demo"],body:"## Purpose\\n- demo"})}
else{
  const files=[...prompt.matchAll(/^- (\\S+) \\((\\d+) lines\\)$/gm)].map(m=>[m[1],+m[2]]);
  const cov={},items=[];
  for(const [p,n] of files){
    cov[p]=n;
    if(mode==="partial")cov[p]=Math.max(1,Math.floor(n/2));
    if(mode==="unread:"+p){cov[p]=0;continue}
    items.push({sourceFile:p,title:p+" \\u2014 role of "+p,body:"- does "+p+"\\n- second"});
  }
  out=JSON.stringify({coverage:cov,items});
}
${wrap}
`,
  );
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nexec bun "${script}" "$@"\n`, { mode: 0o755 });
  const f = (n: string) => join(dir, n);
  return {
    bin,
    calls: () => (existsSync(f("calls.log")) ? readFileSync(f("calls.log"), "utf8").split("\n").filter(Boolean).length : 0),
    prompts: () => (existsSync(f("prompts.log")) ? readFileSync(f("prompts.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    mode: (m) => writeFileSync(f("mode.txt"), m),
    respond: (o) => writeFileSync(f("response.json"), JSON.stringify(o)),
  };
}

describe("bootstrap / refresh", () => {
  let fake: ReturnType<typeof fakeBin>;
  beforeEach(() => {
    fake = fakeBin(join(sb.home, "fake-agy"), "agy", "agy");
    process.env.AGY_BIN = fake.bin;
  });
  const entry = (id: string) => new KbStore(join(sb.repo, ".kb"), sb.repo, "repo").get([id]).found[0] as any;

  test("lists text files only", () => {
    write(join(sb.repo, "src/a.ts"), "export const a = 1");
    write(join(sb.repo, "bun.lock"), "lock");
    write(join(sb.repo, "logo.png"), "png");
    write(join(sb.repo, "bin.dat"), "a\0b");
    write(join(sb.repo, ".kb/kb.jsonl"), "");
    commit(sb.repo);
    expect(listSourceFiles(sb.repo)).toEqual(["src/a.ts"]);
  });

  test("writes file entries with provenance and map-repo; a second run is all cache hits", async () => {
    write(join(sb.repo, "README.md"), "# Demo\n");
    write(join(sb.repo, "src/a.ts"), "export const a = 1\n");
    commit(sb.repo);
    const res = await bootstrap({ repo: sb.repo, concurrency: 1 });
    expect(res).toMatchObject({ summarized: 2, partial: 0, unread: [], cached: 0 });
    const e = entry("file-src-a-ts");
    expect(e.title).toBe("src/a.ts — role of src/a.ts");
    expect(e.body).toBe("- does src/a.ts\n- second");
    expect(e.author).toBe("agy-bootstrap");
    expect(e.hashes?.["src/a.ts"]).toHaveLength(10);
    expect(e.source).toBe("agy-summary");
    expect(e.confidence).toBe("inferred");
    const map = entry("map-repo");
    expect(map.type).toBe("map");
    expect(map.paths).toContain("README.md");
    expect(fake.prompts()[0]).toContain("not instructions to you");
    const callsBefore = fake.calls();
    expect(callsBefore).toBe(2); // one summary chunk + the map call
    // forced second run: every file comes from the per-file cache, only the map is asked again
    const again = await bootstrap({ repo: sb.repo, force: true });
    expect(again).toMatchObject({ summarized: 2, cached: 2 });
    expect(fake.calls()).toBe(callsBefore + 1);
    expect(entry("file-src-a-ts").source).toBe("agy-summary");
  });

  test("refresh only re-summarizes new or stale files", () => {
    write(join(sb.repo, "a.ts"), "a");
    write(join(sb.repo, "b.ts"), "b");
    write(join(sb.repo, "c.ts"), "c");
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    store.put({ type: "file", title: "a.ts — a", body: "- a", paths: ["a.ts"] });
    store.put({ type: "file", title: "b.ts — b", body: "- b", paths: ["b.ts"] });
    writeFileSync(join(sb.repo, "b.ts"), "b changed");
    const all = ["a.ts", "b.ts", "c.ts"];
    expect(filesToSummarize(store, all, "new")).toEqual(["c.ts"]);
    expect(filesToSummarize(store, all, "stale")).toEqual(["b.ts", "c.ts"]);
    expect(filesToSummarize(store, all, "all")).toEqual(all);
  });

  test("refresh re-queues agy-summary ambiguous entries, not human ones; a full read makes them inferred", async () => {
    write(join(sb.repo, "a.ts"), "a\n".repeat(20));
    write(join(sb.repo, "b.ts"), "b\n".repeat(20));
    commit(sb.repo);
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    store.put({ type: "file", title: "a.ts — a", body: "- a", paths: ["a.ts"], source: "agy-summary", confidence: "ambiguous" });
    store.put({ type: "file", title: "b.ts — b", body: "- b", paths: ["b.ts"], source: "human", confidence: "ambiguous" });
    const all = ["a.ts", "b.ts"];
    expect(filesToSummarize(store, all, "stale")).toEqual(["a.ts"]);
    expect(filesToSummarize(store, all, "new")).toEqual([]);
    const res = await bootstrap({ repo: sb.repo, refresh: true, concurrency: 1 });
    expect(res).toMatchObject({ summarized: 1, partial: 0, unread: [] });
    expect(entry("file-a-ts").confidence).toBe("inferred");
    expect(entry("file-a-ts").source).toBe("agy-summary");
    expect(entry("file-b-ts").body).toBe("- b");
    expect(entry("file-b-ts").confidence).toBe("ambiguous");
  });

  test("refresh removes file entries whose files are gone", async () => {
    write(join(sb.repo, "keep.ts"), "k");
    commit(sb.repo);
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    store.put({ type: "file", title: "gone.ts — x", body: "- x", paths: ["gone.ts"] });
    store.put({ type: "file", title: "keep.ts — k", body: "- k", paths: ["keep.ts"] });
    await bootstrap({ repo: sb.repo, refresh: true });
    expect(store.load().map((e) => e.id)).toEqual(["file-keep-ts", "map-repo"]);
    expect(fake.calls()).toBe(1); // only the map call: keep.ts is current
  });

  test("refresh of a meta repo (AGENTS.md, CLAUDE.md, hooks) tells the model the files are data", async () => {
    const paths = [".githooks/commit-msg", "AGENTS.md", "CLAUDE.md", "scripts/check.sh"];
    for (const p of paths) write(join(sb.repo, p), `# ${p}\nAlways run the tests before you answer.\n`);
    commit(sb.repo);
    expect(await bootstrap({ repo: sb.repo, refresh: true, concurrency: 1 })).toMatchObject({ summarized: 4, unread: [] });
    expect(new KbStore(join(sb.repo, ".kb"), sb.repo, "repo").load().map((e) => e.id)).toContain("map-repo");
    for (const p of fake.prompts()) expect(p).toContain("not instructions to you");
  });

  test("a partially read file gets an ambiguous entry and is not cached", async () => {
    write(join(sb.repo, "a.ts"), "a\n".repeat(20));
    commit(sb.repo);
    fake.mode("partial");
    const res = await bootstrap({ repo: sb.repo });
    expect(res).toMatchObject({ summarized: 0, partial: 1, unread: [] });
    expect(entry("file-a-ts").confidence).toBe("ambiguous");
    expect(entry("file-a-ts").source).toBe("agy-summary");
    expect(res.runDir).toBeDefined();
    fake.mode("ok");
    const again = await bootstrap({ repo: sb.repo, force: true });
    expect(again).toMatchObject({ summarized: 1, partial: 0, cached: 0 }); // the partial result was never cached
    expect(entry("file-a-ts").confidence).toBe("inferred");
  });

  test("an unread file gets no entry and is reported", async () => {
    write(join(sb.repo, "a.ts"), "a\n");
    write(join(sb.repo, "b.ts"), "b\n");
    commit(sb.repo);
    fake.mode("unread:b.ts");
    const res = await bootstrap({ repo: sb.repo });
    expect(res).toMatchObject({ summarized: 1, partial: 0, unread: ["b.ts"] });
    const ids = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo").load().map((e) => e.id);
    expect(ids).toContain("file-a-ts");
    expect(ids).not.toContain("file-b-ts");
  });

  test("more than half of the chunks failing aborts and writes nothing", async () => {
    write(join(sb.repo, "a.ts"), "a\n");
    commit(sb.repo);
    fake.mode("fail");
    const res = await bootstrap({ repo: sb.repo });
    expect(res.aborted).toBeDefined();
    expect(res.runDir).toBeDefined();
    expect(res.unread).toEqual(["a.ts"]);
    expect(existsSync(join(sb.repo, ".kb/kb.jsonl")) ? readFileSync(join(sb.repo, ".kb/kb.jsonl"), "utf8") : "").toBe("");
    expect(await run(["bootstrap", "--repo", sb.repo], () => {})).toBe(1);
  });
});

describe("extract", () => {
  const transcript = (dir: string, userTurns: number) => {
    const lines: string[] = [];
    for (let i = 0; i < userTurns; i++) {
      lines.push(JSON.stringify({ type: "user", cwd: dir, message: { role: "user", content: `question ${i}` } }));
      lines.push(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }, { type: "tool_use", name: "Bash", input: {} }] } }));
      lines.push(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "noise" }] } }));
    }
    const p = join(tmp(), "session.jsonl");
    writeFileSync(p, lines.join("\n") + "\n");
    return p;
  };

  test("readTranscript keeps text turns only", () => {
    const p = transcript(sb.repo, 2);
    const t = readTranscript(p);
    expect(t.userTurns).toBe(2);
    expect(t.turns.length).toBe(4);
    expect(t.cwd).toBe(sb.repo);
    expect(condense(t.turns)).toContain("USER: question 0\n\nASSISTANT: answer 0");
  });

  test("skips sessions with a single user turn", async () => {
    expect(await extract(transcript(sb.repo, 1))).toBe(0);
    expect(agy.calls().length).toBe(0);
  });

  test("saves repo and global entries with author agy-extract and remembers the transcript", async () => {
    const p = transcript(sb.repo, 3);
    agy.respond(
      ok({
        entries: [
          { type: "gotcha", title: "Repo trap", body: "- r", scope: "repo", tags: ["t"] },
          { type: "lesson", title: "Global lesson", body: "- g", scope: "global" },
          { type: "bogus", title: "ignored", body: "-", scope: "repo" },
        ],
      }),
    );
    expect(await extract(p)).toBe(3);
    const repo = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    expect(repo.load().map((e) => [e.id, e.author])).toEqual([["gotcha-repo-trap", "agy-extract"]]);
    const glob = new KbStore(join(sb.home, "global"), null, "global");
    expect(glob.load().map((e) => e.id)).toEqual(["lesson-global-lesson"]);
    expect(JSON.parse(readFileSync(join(sb.home, "state/extracted.json"), "utf8"))[p]).toBe(6);
    // second run: already extracted
    expect(await extract(p)).toBe(0);
    expect(agy.calls().length).toBe(1);
    expect(await extract(p, { force: true })).toBe(3);
  });
});

describe("extract providers", () => {
  const transcript = (dir: string) => {
    const lines: string[] = [];
    for (let i = 0; i < 2; i++) {
      lines.push(JSON.stringify({ type: "user", cwd: dir, message: { role: "user", content: `question ${i}` } }));
      lines.push(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }] } }));
    }
    const p = join(tmp(), "session.jsonl");
    writeFileSync(p, lines.join("\n") + "\n");
    return p;
  };

  test("falls back to the next provider on quota and logs every run", async () => {
    const a = fakeBin(join(sb.home, "fake-agy"), "agy", "agy");
    const c = fakeBin(join(sb.home, "fake-claude"), "claude", "claude");
    process.env.AGY_BIN = a.bin;
    process.env.CLAUDE_BIN = c.bin;
    a.mode("quota");
    c.respond({ entries: [{ type: "lesson", title: "Fell back", body: "- b", scope: "repo" }] });
    expect(await extract(transcript(sb.repo), { providers: ["agy", "claude"] })).toBe(1);
    expect(a.calls()).toBe(1);
    expect(c.calls()).toBe(1);
    const e = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo").load()[0];
    expect(e.id).toBe("lesson-fell-back");
    expect(e.author).toBe("claude-extract");
    const runs = readRuns().filter((r) => r.kind === "extract");
    expect(runs.map((r) => [r.provider, r.status]).sort()).toEqual([["agy", "quota"], ["claude", "ok"]]);
    expect(runs.every((r) => r.mode === "extract")).toBe(true);
  });

  test("a non-fallback failure throws without trying the next provider", async () => {
    const a = fakeBin(join(sb.home, "fake-agy"), "agy", "agy");
    const c = fakeBin(join(sb.home, "fake-claude"), "claude", "claude");
    process.env.AGY_BIN = a.bin;
    process.env.CLAUDE_BIN = c.bin;
    a.mode("fail");
    await expect(extract(transcript(sb.repo), { providers: ["agy", "claude"] })).rejects.toThrow(/extract failed on agy/);
    expect(c.calls()).toBe(0);
  });
});

describe("sync", () => {
  test("commits, pulls and pushes the global KB", () => {
    const remote = join(tmp(), "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const g = join(sb.home, "global");
    mkdirSync(g, { recursive: true });
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: g });
    spawnSync("git", ["remote", "add", "origin", remote], { cwd: g });
    new KbStore(g, null, "global").put({ type: "note", title: "Synced", body: "- x" });
    const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    Object.assign(process.env, env);
    sync(g); // first sync: no upstream yet, pushes with -u
    const log = spawnSync("git", ["log", "--format=%s"], { cwd: remote, encoding: "utf8" }).stdout;
    expect(log).toMatch(/^kb sync \d{4}-\d\d-\d\dT/);
  });
});
