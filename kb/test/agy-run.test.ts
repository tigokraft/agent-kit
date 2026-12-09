import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MODEL,
  changedBetween,
  cleanResponse,
  codePrompt,
  conversationLine,
  parseArgs,
  reviewPrompt,
  run,
  snapshot,
  statusLine,
  agyArgs,
} from "../../bin/agy-run-lib.ts";
import { mockAgy, sandbox, write } from "./helpers.ts";

const script = join(import.meta.dir, "../../bin/agy-run.ts");
const reply = (response: string, extra: object = {}) => ({
  conversation_id: "632567eb-221a-4e8c-bd51-252fd3d1f6b6",
  status: "SUCCESS",
  response,
  usage: { input_tokens: 149341, output_tokens: 35697 },
  ...extra,
});
const DONE = "SUMMARY: Did it.\n\nFILES:\n- a.txt: created\n\nQUESTIONS: none\n\nNOTES: none";

describe("parseArgs", () => {
  test("defaults", () => {
    expect(parseArgs([], {})).toEqual({ model: DEFAULT_MODEL, timeout: 900, review: false, noDiff: false });
    expect(DEFAULT_MODEL).toBe("gemini-4-hydrogen-medium");
  });
  test("AGY_RUN_MODEL env and --model flag", () => {
    expect((parseArgs([], { AGY_RUN_MODEL: "m-env" }) as any).model).toBe("m-env");
    expect((parseArgs(["--model", "m-flag"], { AGY_RUN_MODEL: "m-env" }) as any).model).toBe("m-flag");
  });
  test("all flags", () => {
    expect(parseArgs(["--dir", "/r", "--worktree", "docker", "--continue", "abc", "--timeout", "1200", "--model", "x"], {})).toEqual({
      model: "x", dir: "/r", worktree: "docker", continue: "abc", timeout: 1200, review: false, noDiff: false,
    });
    expect(parseArgs(["--review", "--base", "90e653c", "--no-diff"], {})).toMatchObject({ review: true, base: "90e653c", noDiff: true });
  });
  test("usage errors", () => {
    expect(parseArgs(["--bogus"], {})).toEqual({ error: "unknown flag --bogus" });
    expect(parseArgs(["--timeout"], {})).toEqual({ error: "--timeout needs a value" });
    expect(parseArgs(["--timeout", "abc"], {})).toHaveProperty("error");
    expect(parseArgs(["stray"], {})).toHaveProperty("error");
    expect(parseArgs(["--review", "--worktree", "w"], {})).toHaveProperty("error");
  });
});

describe("pure helpers", () => {
  test("agy flags go before -p and the mode follows code vs review", () => {
    const code = agyArgs({ model: "m", timeout: 60, review: false, noDiff: false }, "P");
    expect(code).toEqual(["--model", "m", "--mode", "accept-edits", "--output-format", "json", "--print-timeout", "60s", "-p", "P"]);
    const rev = agyArgs({ model: "m", timeout: 60, review: true, noDiff: false, continue: "cid" }, "P");
    expect(rev).toContain("plan");
    expect(rev.slice(-4)).toEqual(["--conversation", "cid", "-p", "P"]);
  });
  test("status and conversation lines match the old format", () => {
    const o = { model: "gemini-3.8-flash-high", timeout: 900, review: false, noDiff: false };
    expect(statusLine(true, o, 65, { input_tokens: 149341, output_tokens: 35697 })).toBe("STATUS: ok · code · gemini-3.8-flash-high · 65s · agy tokens in 149341 out 35697");
    expect(statusLine(true, { ...o, review: true }, 21, { input_tokens: 1, output_tokens: 2 })).toContain("ok · review ·");
    expect(conversationLine("abc", o)).toBe("CONVERSATION: abc  (follow-up: agy-run --continue abc)");
    expect(conversationLine("abc", { ...o, worktree: "docker" })).toBe("CONVERSATION: abc  (follow-up: agy-run --continue abc --worktree docker)");
  });
  test("cleanResponse strips file:// links but keeps link text and normal links", () => {
    expect(cleanResponse("see [store.rs](file:///Users/x/store.rs#L3) and [docs](https://a.b/c)\n")).toBe("see store.rs and [docs](https://a.b/c)");
  });
  test("prompts carry the brief, the report format and the diff", () => {
    expect(codePrompt("GOAL: x")).toStartWith("GOAL: x\n");
    expect(codePrompt("GOAL: x")).toContain("SUMMARY:");
    expect(codePrompt("GOAL: x")).toContain("CANNOT run shell commands");
    const r = reviewPrompt("check it", "diff body");
    expect(r).toContain("diff body");
    expect(r).toContain("VERDICT: ok | fix-first");
    expect(reviewPrompt("check it", null)).not.toContain("git diff");
  });
});

describe("run with a fake agy", () => {
  let sb: ReturnType<typeof sandbox>;
  let agy: ReturnType<typeof mockAgy>;
  let env: Record<string, string>;
  beforeEach(() => {
    sb = sandbox();
    write(join(sb.repo, "README.md"), "# demo\n");
    spawnSync("git", ["add", "-A"], { cwd: sb.repo });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "chore: init"], { cwd: sb.repo });
    agy = mockAgy(join(sb.home, "mock"), reply(DONE));
    env = { ...(process.env as Record<string, string>), AGY_BIN: agy.bin };
  });
  const inRepo = async <T>(fn: () => Promise<T>) => {
    const cwd = process.cwd();
    process.chdir(sb.repo);
    try {
      return await fn();
    } finally {
      process.chdir(cwd);
    }
  };

  test("code run: STATUS / CONVERSATION / CHANGED / report, exit 0", async () => {
    agy.side(`echo "line" >> README.md\nprintf 'a\\nb\\n' > new.txt`);
    const r = await inRepo(() => run([], "GOAL: edit", env));
    expect(r.code).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toMatch(/^STATUS: ok · code · gemini-4-hydrogen-medium · \d+s · agy tokens in 149341 out 35697$/);
    expect(lines[1]).toBe("CONVERSATION: 632567eb-221a-4e8c-bd51-252fd3d1f6b6  (follow-up: agy-run --continue 632567eb-221a-4e8c-bd51-252fd3d1f6b6)");
    expect(lines[2]).toBe("CHANGED (2):");
    expect(r.stdout).toMatch(/ README\.md \| 1 \+\n 1 file changed, 1 insertion\(\+\)\n new\.txt \(new, 2 lines\)\n\nSUMMARY: Did it\./);
    expect(r.stdout).toEndWith("QUESTIONS: none\n\nNOTES: none");
    const argv = agy.calls()[0];
    expect(argv.at(-1)).toContain("GOAL: edit");
    expect(argv[argv.indexOf("--mode") + 1]).toBe("accept-edits");
  });

  test("files that were already dirty are not reported unless the run changed them", async () => {
    write(join(sb.repo, "old.txt"), "was here before");
    const r = await inRepo(() => run([], "GOAL: nothing", env));
    expect(r.stdout).toContain("CHANGED: none");
    expect(r.stdout).not.toContain("old.txt");
  });

  test("--worktree creates .worktrees/<name> on branch agy/<name>, runs there and reports it", async () => {
    agy.side(`echo hi > from-agy.txt`);
    const r = await inRepo(() => run(["--worktree", "docker"], "GOAL: x", env));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("(follow-up: agy-run --continue 632567eb-221a-4e8c-bd51-252fd3d1f6b6 --worktree docker)");
    expect(r.stdout).toContain("WORKTREE: .worktrees/docker (branch agy/docker)");
    expect(r.stdout).toContain("from-agy.txt (new, 1 lines)");
    expect(existsSync(join(sb.repo, ".worktrees/docker/from-agy.txt"))).toBe(true);
    expect(existsSync(join(sb.repo, "from-agy.txt"))).toBe(false);
    expect(spawnSync("git", ["branch", "--list", "agy/docker"], { cwd: sb.repo, encoding: "utf8" }).stdout).toContain("agy/docker");
    expect(readFileSync(join(sb.repo, ".git/info/exclude"), "utf8")).toContain(".worktrees/");
    // reusing the worktree for the follow-up
    const again = await inRepo(() => run(["--worktree", "docker", "--continue", "cid"], "fix it", env));
    expect(again.code).toBe(0);
    expect(agy.calls()[1]).toContain("--conversation");
  });

  test("--dir picks the repo", async () => {
    agy.side(`echo x > d.txt`);
    const r = await run(["--dir", sb.repo], "GOAL", env);
    expect(r.stdout).toContain("d.txt (new, 1 lines)");
  });

  test("review: plan mode, git diff HEAD appended, no CHANGED, DENIED line, empty response shows raw output", async () => {
    writeFileSync(join(sb.repo, "README.md"), "# demo\nchanged\n");
    agy.respond(reply("", { denied_actions: [{ action: "read_file", display_name: "ViewFile" }] }));
    const r = await inRepo(() => run(["--review"], "Review the readme", env));
    expect(r.code).toBe(0);
    const argv = agy.calls()[0];
    expect(argv[argv.indexOf("--mode") + 1]).toBe("plan");
    expect(argv.at(-1)).toContain("+changed");
    expect(r.stdout).toContain("STATUS: ok · review ·");
    expect(r.stdout).not.toContain("CHANGED");
    expect(r.stdout).toContain("DENIED: ViewFile\n\n{");
  });

  test("review: --no-diff omits the diff, --base diffs against the ref", async () => {
    await inRepo(() => run(["--review", "--no-diff"], "look", env));
    expect(agy.calls()[0].at(-1)).not.toContain("git diff");
    write(join(sb.repo, "b.txt"), "b\n");
    spawnSync("git", ["add", "-A"], { cwd: sb.repo });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "feat: b"], { cwd: sb.repo });
    await inRepo(() => run(["--review", "--base", "HEAD~1"], "look", env));
    expect(agy.calls()[1].at(-1)).toContain("+b");
  });

  test("failure: non-SUCCESS status and garbage output exit 1", async () => {
    agy.respond({ status: "ERROR", response: "model overloaded", conversation_id: "c9" });
    const bad = await inRepo(() => run([], "x", env));
    expect(bad.code).toBe(1);
    expect(bad.stdout).toMatch(/^STATUS: failed · code · gemini-4-hydrogen-medium · \d+s\nCONVERSATION: c9 /);
    expect(bad.stdout).toContain("agy ERROR: model overloaded");
    agy.respond("totally not json");
    const junk = await inRepo(() => run([], "x", env));
    expect(junk.code).toBe(1);
    expect(junk.stdout).toContain("agy exit 0: totally not json");
    const missing = await inRepo(() => run([], "x", { ...env, AGY_BIN: "/nonexistent/agy" }));
    expect(missing.code).toBe(1);
  });

  test("usage errors exit 2: empty brief, not a repo, bad flag", async () => {
    expect((await inRepo(() => run([], "", env))).code).toBe(2);
    expect((await run(["--dir", "/"], "x", env)).code).toBe(2);
    expect((await inRepo(() => run(["--nope"], "x", env))).code).toBe(2);
  });

  test("snapshot / changedBetween detect edits to already-dirty files", () => {
    write(join(sb.repo, "dirty.txt"), "1");
    const a = snapshot(sb.repo);
    writeFileSync(join(sb.repo, "dirty.txt"), "2");
    write(join(sb.repo, "other.txt"), "x");
    expect(changedBetween(a, snapshot(sb.repo))).toEqual(["dirty.txt", "other.txt"]);
  });
});

describe("the executable", () => {
  test("--help prints the header comment and exits 2", () => {
    const r = spawnSync("bun", [script, "--help"], { encoding: "utf8", input: "" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("//   agy-run [--model m] [--dir path] [--worktree name] [--continue <conversation_id>] [--timeout s] < brief");
    expect(r.stdout).toContain("// Exit codes: 0 ok · 1 agy failed (fall back to the coder subagent) · 2 usage error.");
  });
  test("reads the brief from stdin, prints the report, exits with the run code", () => {
    const sb = sandbox();
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "chore: init"], { cwd: sb.repo });
    const agy = mockAgy(join(sb.home, "mock"), reply(DONE));
    const r = spawnSync("bun", [script], { cwd: sb.repo, encoding: "utf8", input: "GOAL: x\n", env: { ...process.env, AGY_BIN: agy.bin } });
    expect(r.status).toBe(0);
    expect(r.stdout).toStartWith("STATUS: ok · code ·");
    const empty = spawnSync("bun", [script], { cwd: sb.repo, encoding: "utf8", input: "  \n", env: { ...process.env, AGY_BIN: agy.bin } });
    expect(empty.status).toBe(2);
    expect(empty.stderr).toContain("agy-run: empty brief on stdin");
  });
});
