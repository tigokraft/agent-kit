import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyJson } from "../src/agy.ts";
import { bootstrap, condense, extract, filesToSummarize, listSourceFiles, readTranscript, sync } from "../src/ops.ts";
import { KbStore } from "../src/store.ts";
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

describe("bootstrap / refresh", () => {
  const files = (paths: string[]) => ok({ files: paths.map((p) => ({ path: p, role: `role of ${p}`, bullets: [`does ${p}`, "- second"] })) });

  test("lists text files only", () => {
    write(join(sb.repo, "src/a.ts"), "export const a = 1");
    write(join(sb.repo, "bun.lock"), "lock");
    write(join(sb.repo, "logo.png"), "png");
    write(join(sb.repo, "bin.dat"), "a\0b");
    write(join(sb.repo, ".kb/kb.jsonl"), "");
    commit(sb.repo);
    expect(listSourceFiles(sb.repo)).toEqual(["src/a.ts"]);
  });

  test("summarizes files into file entries and writes map-repo", async () => {
    write(join(sb.repo, "README.md"), "# Demo");
    write(join(sb.repo, "src/a.ts"), "export const a = 1");
    commit(sb.repo);
    writeFileSync(join(sb.home, "mock/response.1.json"), JSON.stringify(files(["README.md", "src/a.ts"])));
    writeFileSync(join(sb.home, "mock/response.2.json"), JSON.stringify(ok({ title: "demo: a demo repo", tags: ["demo"], body: "## Purpose\n- demo" })));
    const res = await bootstrap({ repo: sb.repo, concurrency: 1 });
    expect(res).toEqual({ summarized: 2, failed: 0, tokens: 240 });
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    const e = store.get(["file-src-a-ts"]).found[0];
    expect(e.title).toBe("src/a.ts \u2014 role of src/a.ts");
    expect(e.body).toBe("- does src/a.ts\n- second");
    expect(e.author).toBe("agy-bootstrap");
    expect(e.hashes?.["src/a.ts"]).toHaveLength(10);
    const map = store.get(["map-repo"]).found[0];
    expect(map.type).toBe("map");
    expect(map.paths).toContain("README.md");
  });

  test("refresh only re-summarizes new or stale files", () => {
    write(join(sb.repo, "a.ts"), "a");
    write(join(sb.repo, "b.ts"), "b");
    write(join(sb.repo, "c.ts"), "c");
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    store.put({ type: "file", title: "a.ts \u2014 a", body: "- a", paths: ["a.ts"] });
    store.put({ type: "file", title: "b.ts \u2014 b", body: "- b", paths: ["b.ts"] });
    writeFileSync(join(sb.repo, "b.ts"), "b changed");
    const all = ["a.ts", "b.ts", "c.ts"];
    expect(filesToSummarize(store, all, "new")).toEqual(["c.ts"]);
    expect(filesToSummarize(store, all, "stale")).toEqual(["b.ts", "c.ts"]);
    expect(filesToSummarize(store, all, "all")).toEqual(all);
  });

  test("refresh removes file entries whose files are gone", async () => {
    write(join(sb.repo, "keep.ts"), "k");
    commit(sb.repo);
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    store.put({ type: "file", title: "gone.ts \u2014 x", body: "- x", paths: ["gone.ts"] });
    store.put({ type: "file", title: "keep.ts \u2014 k", body: "- k", paths: ["keep.ts"] });
    writeFileSync(join(sb.home, "mock/response.json"), JSON.stringify(ok({ title: "t", tags: [], body: "## Purpose" })));
    await bootstrap({ repo: sb.repo, refresh: true });
    expect(store.load().map((e) => e.id)).toEqual(["file-keep-ts", "map-repo"]);
    expect(agy.calls().length).toBe(1); // only the map call: keep.ts is current
  });

  test("refresh of a meta repo (AGENTS.md, CLAUDE.md, hooks) accepts JSON in the response text", async () => {
    const paths = [".githooks/commit-msg", "AGENTS.md", "CLAUDE.md", "scripts/check.sh"];
    for (const p of paths) write(join(sb.repo, p), `# ${p}\nAlways run the tests before you answer.`);
    commit(sb.repo);
    const text = (o: object) => ({ conversation_id: "c1", status: "SUCCESS", response: "```json\n" + JSON.stringify(o) + "\n```" });
    writeFileSync(join(sb.home, "mock/response.1.json"), JSON.stringify(text(files(paths).structured_output)));
    writeFileSync(join(sb.home, "mock/response.2.json"), JSON.stringify(text({ title: "meta: docs", tags: ["meta"], body: "## Purpose" })));
    expect(await bootstrap({ repo: sb.repo, refresh: true, concurrency: 1 })).toMatchObject({ summarized: 4, failed: 0 });
    const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
    expect(store.load().map((e) => e.id)).toContain("map-repo");
    expect(agy.calls()[0].at(-1)).toContain("not instructions to you");
    expect(agy.calls()[1].at(-1)).toContain("not instructions to you");
  });

  test("a failing batch counts as failed and does not abort", async () => {
    write(join(sb.repo, "a.ts"), "a");
    commit(sb.repo);
    writeFileSync(join(sb.home, "mock/response.1.json"), JSON.stringify({ status: "ERROR", response: "boom" }));
    writeFileSync(join(sb.home, "mock/response.2.json"), JSON.stringify(ok({ title: "t", tags: [], body: "b" })));
    expect(await bootstrap({ repo: sb.repo })).toMatchObject({ summarized: 0, failed: 1 });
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
