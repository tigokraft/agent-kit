import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { countTests, run } from "../../bin/piece-gate-lib.ts";
import { tmp, write } from "./helpers.ts";

const CLI = join(import.meta.dir, "../../bin/piece-gate.ts");

const LIB = `pub fn add(a: u32, b: u32) -> u32 {
    todo!() // piece: add
}

pub fn sub(a: u32, b: u32) -> u32 {
    todo!() // piece: add-more
}
`;
const DONE = LIB.replace("todo!() // piece: add\n", "a + b\n");
const TESTS = `#[test]
#[ignore = "piece: add"]
fn adds() {
    assert_eq!(add(1, 2), 3);
}

#[test]
#[ignore = "piece: add-more"]
fn subs() {
    assert_eq!(sub(3, 2), 1);
}
`;
const UNIGNORED = TESTS.replace('#[ignore = "piece: add"]\n', "");

const CARGO_OK = "test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured\n";

let repo: string;
let fake: string;
let base: string;

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function put(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function commit(files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) put(path, content);
  git("add", "-A");
  git("commit", "-qm", "change");
}

/** A test command that prints `output` and exits with `code`. */
function fakeTests(output: string, code = 0): string[] {
  write(fake, `process.stdout.write(${JSON.stringify(output)});\nprocess.exit(${code});\n`);
  return [process.execPath, fake];
}

function gate(command = fakeTests(CARGO_OK), extra: string[] = [], tests = "3") {
  return run(
    ["--piece", "add", "--base", base, "--allow", "src", "--test-file", "tests/add.rs", "--tests", tests, ...extra, "--", ...command],
    repo,
    process.env,
  );
}

function expectFail(r: ReturnType<typeof gate>, check: string, ...parts: string[]): void {
  expect(r.code).toBe(1);
  expect(r.stdout.split("\n")[0]).toBe("GATE fail add");
  expect(r.stdout).toContain(`check: ${check}:`);
  for (const p of parts) expect(r.stdout).toContain(p);
  expect(r.stdout.split("\n").length).toBeLessThanOrEqual(12);
}

function expectReview(r: ReturnType<typeof gate>, ...changed: string[]): void {
  const lines = r.stdout.split("\n");
  expect(lines[0]).toBe("GATE review add");
  expect(lines.filter((l) => l.startsWith("test changed: "))).toEqual(changed.map((c) => `test changed: ${c}`));
  expect(lines.length).toBeLessThanOrEqual(12);
  expect(r.code).toBe(3);
}

beforeEach(() => {
  const dir = tmp("piece-gate-test-");
  repo = join(dir, "repo");
  fake = join(dir, "fake-test.js");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  commit({ "src/lib.rs": LIB, "tests/add.rs": TESTS });
  base = git("rev-parse", "HEAD");
});

describe("piece-gate", () => {
  test("passes a finished piece and ignores .kb and .orchestrate", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    put(".kb/x", "x");
    put(".orchestrate/x/brief.md", "x");
    const head = git("rev-parse", "HEAD");
    const r = gate();
    expect(r.stdout.replace(/\nrecord: .*\.json$/, "")).toBe("GATE pass add\ntests: 3 passed, 1 ignored (need 3)");
    expect(r.code).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(head);
  });

  test("counts bun output, warns on a new signature, keeps a moved one", () => {
    const [first, second] = DONE.split("\n\n") as [string, string];
    commit({ "src/lib.rs": `${second}\n${first}\npub fn extra() {}\n`, "tests/add.rs": UNIGNORED });
    const r = gate(fakeTests(" 3 pass\n 1 skip\n 0 fail\nRan 4 tests across 1 file.\n"));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("tests: 3 passed, 1 ignored");
    expect(r.stdout).toContain("warning: new signature src/lib.rs: pub fn extra() {}");
  });

  test("fails a dirty tree: modified, staged, untracked, hidden", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    put("src/new.rs", "x");
    expectFail(gate(), "tree", "src/new.rs");
    git("add", "src/new.rs");
    expectFail(gate(), "tree", "src/new.rs");
    git("rm", "-qf", "src/new.rs");
    put("src/lib.rs", LIB);
    expectFail(gate(), "tree", "src/lib.rs");
    git("update-index", "--assume-unchanged", "src/lib.rs");
    expectFail(gate(), "tree", "hidden from git status: src/lib.rs");
  });

  test("fails a file out of scope", () => {
    commit({ "src/lib.rs": DONE, "srcx/other.rs": "x\n" });
    expectFail(gate(), "scope", "srcx/other.rs");
  });

  test("asks for review of an edited, weakened or extended test", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED.replace("add(1, 2), 3", "add(1, 2), add(1, 2)") });
    expectReview(gate(), "+1 -2 tests/add.rs");
    commit({ "tests/add.rs": UNIGNORED.replace("add(1, 2), 3);\n", "add(1, 2), 3);\n    assert_eq!(add(0, 0), 0);\n") });
    expectReview(gate(), "+1 -1 tests/add.rs");
  });

  test("asks for review of a deleted test, one test or the whole file", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED.slice(UNIGNORED.indexOf("#[test]", 1)) });
    expectReview(gate(), "+0 -6 tests/add.rs");
    rmSync(join(repo, "tests/add.rs"));
    commit({});
    expectReview(gate(), "+0 -11 tests/add.rs");
  });

  test("asks for review when another piece's marker is deleted", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED.replace('#[ignore = "piece: add-more"]\n', "") });
    expectReview(gate(), "+0 -2 tests/add.rs");
  });

  test("asks for review of a deleted assertion that carries a trailing marker", () => {
    const marked = TESTS.replace("add(1, 2), 3);", "add(1, 2), 3); // piece: add");
    commit({ "tests/add.rs": marked });
    base = git("rev-parse", "HEAD");
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED.replace("    assert_eq!(add(1, 2), 3);\n", "") });
    expectReview(gate(), "+0 -2 tests/add.rs");
  });

  test("a changed test does not soften another failure, which still names it", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED.replace("add(1, 2), 3", "add(1, 2), 4") });
    const named = "test changed: +1 -2 tests/add.rs";
    expectFail(gate(fakeTests(CARGO_OK), [], "4"), "tests", "only 3 test(s) passed", named, "log: ");
    put("src/new.rs", "x");
    expectFail(gate(), "tree", "src/new.rs", named);
  });

  test("keeps many changed test files within the line limit", () => {
    const files = Array.from({ length: 15 }, (_, i) => `tests/t${i}.rs`);
    commit(Object.fromEntries(files.map((f) => [f, "a\n"])));
    base = git("rev-parse", "HEAD");
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED, ...Object.fromEntries(files.map((f) => [f, "b\n"])) });
    const flags = files.flatMap((f) => ["--test-file", f]);
    const r = gate(fakeTests(CARGO_OK), flags);
    expect(r.code).toBe(3);
    expect(r.stdout.split("\n").length).toBe(12);
    expect(r.stdout).toContain("(+7 more)");
    const failed = gate(fakeTests(CARGO_OK), flags, "4");
    expectFail(failed, "tests", "test changed: +1 -1 tests/t0.rs", "more)", "log: ");
  });

  test("passes each allowed marker line form", () => {
    for (const line of ['  #[ignore = "piece: add"]', "// piece: add", "  /* piece: add */", "  true || // piece: add"]) {
      commit({ "src/lib.rs": LIB, "tests/add.rs": `${line}\n${UNIGNORED}` });
      base = git("rev-parse", "HEAD");
      commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
      expect(gate().stdout).toStartWith("GATE pass add");
    }
  });

  test("ignores markers quoted in .kb", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED, ".kb/kb.jsonl": "piece: add\n" });
    expect(gate(fakeTests(CARGO_OK), ["--allow", ".kb"]).code).toBe(0);
  });

  test("fails a changed pub(...) signature", () => {
    commit({ "src/lib.rs": `${LIB}pub(crate) fn helper() {}\n` });
    base = git("rev-parse", "HEAD");
    commit({ "src/lib.rs": `${DONE}pub(crate) fn helper(x: u32) {}\n`, "tests/add.rs": UNIGNORED });
    expectFail(gate(), "signatures", "src/lib.rs: pub(crate) fn helper() {}");
  });

  test("fails a changed or removed signature", () => {
    commit({ "src/lib.rs": DONE.replace("pub fn add(a: u32,", "pub fn add(a: u64,"), "tests/add.rs": UNIGNORED });
    expectFail(gate(), "signatures", "src/lib.rs: pub fn add(a: u32, b: u32) -> u32 {", "warning: new signature");
    expect(gate(fakeTests(CARGO_OK), ["--signature", "^nothing"]).code).toBe(0);
  });

  test("fails a marker left anywhere in tracked files", () => {
    commit({ "src/lib.rs": DONE });
    expectFail(gate(), "finished", "tests/add.rs:2:");
  });

  test("fails an added todo, default or custom", () => {
    commit({ "src/lib.rs": DONE.replace("a + b\n", "unimplemented!()\n"), "tests/add.rs": UNIGNORED });
    expectFail(gate(), "finished", "src/lib.rs: unimplemented!()");
    commit({ "src/lib.rs": DONE.replace("a + b\n", "a + b // FIXME\n") });
    expectFail(gate(fakeTests(CARGO_OK), ["--unfinished", "FIXME"]), "finished", "FIXME");
  });

  test("fails zero matched tests and missing counts with exit 0", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    const zero = "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out\n";
    expectFail(gate(fakeTests(zero)), "tests", "only 0 test(s) passed", "log: ");
    expectFail(gate(fakeTests("all good, 99 pass\n")), "tests", "no test count");
  });

  test("fails too few tests", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    expectFail(gate(fakeTests(CARGO_OK), [], "4"), "tests", "only 3 test(s) passed, need 4");
  });

  test("fails failing tests with their names and a log file", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    const names = Array.from({ length: 30 }, (_, i) => `test t::n${i} ... FAILED\n`).join("");
    const out = `${names}(fail) adds > numbers [0.12ms]\ntest result: FAILED. 3 passed; 30 failed; 0 ignored\n`;
    const r = gate(fakeTests(out, 101));
    expectFail(r, "tests", "exited 101", "failed: t::n0", "more)");
    const log = /log: (.*)/.exec(r.stdout)![1]!;
    expect(readFileSync(log, "utf8")).toBe(out);
    rmSync(dirname(log), { recursive: true });
    expect(countTests(out).names).toContain("adds > numbers");
  });

  test("fails when HEAD equals BASE", () => {
    expectFail(gate(), "scope", "HEAD equals BASE");
  });

  test("exits 2 on usage errors", () => {
    const ok = ["--piece", "add", "--base", base, "--allow", "src", "--tests", "1", "--", "true"];
    const without = (flag: string) => ok.filter((_, i) => ok[i] !== flag && ok[i - 1] !== flag);
    for (const argv of [
      without("--piece"),
      without("--base"),
      without("--allow"),
      without("--tests"),
      ok.slice(0, -2),
      ["--tests", "0", ...without("--tests")],
      ["--test-file", "tests/typo.rs", ...ok],
      ["--unfinished", "(", ...ok],
      ["--base", "nope", ...without("--base")],
    ]) {
      expect(run(argv, repo, process.env).code).toBe(2);
    }
  });

  test("CLI runs from a subdirectory and prints the verdict", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    const r = spawnSync(
      process.execPath,
      [CLI, "--piece", "add", "--base", base, "--allow", "src", "--test-file", "tests/add.rs", "--tests", "3", "--", ...fakeTests(CARGO_OK)],
      { cwd: join(repo, "src"), encoding: "utf8" },
    );
    expect(r.stdout).toStartWith("GATE pass add");
    expect(r.status).toBe(0);
  });
});

/** The record the gate's last output line points to. */
function recordOf(r: ReturnType<typeof gate>): Record<string, any> {
  const path = /^record: (.*)$/.exec(r.stdout.split("\n").at(-1)!)![1]!;
  expect(dirname(path)).toBe(join(repo, ".git", "gate"));
  return JSON.parse(readFileSync(path, "utf8"));
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** A test command that runs `script` first, then reports passing tests. */
function actingTests(script: string): string[] {
  write(fake, `${script}\nprocess.stdout.write(${JSON.stringify(CARGO_OK)});\n`);
  return [process.execPath, fake];
}

describe("piece-gate record", () => {
  test("is written for pass, review and fail, with a log that matches its hash", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    const passed = gate();
    const record = recordOf(passed);
    expect(record).toMatchObject({
      result: "pass",
      check: null,
      reason: null,
      piece: "add",
      base,
      head: git("rev-parse", "HEAD"),
      tree: git("rev-parse", "HEAD^{tree}"),
      worktree: repo,
      command: [process.execPath, fake],
      exit_code: 0,
      passed: 3,
      failed: 0,
      ignored: 1,
      failed_tests: [],
      changed_tests: [],
    });
    expect(record.args).toContain("--tests");
    expect(Date.parse(record.finished)).toBeGreaterThanOrEqual(Date.parse(record.started));
    expect(readFileSync(record.log, "utf8")).toBe(CARGO_OK);
    expect(record.log_sha256).toBe(sha256(record.log));
    expect(git("status", "--porcelain")).toBe("");

    const failed = recordOf(gate(fakeTests("test t::a ... FAILED\ntest result: FAILED. 3 passed; 1 failed; 0 ignored\n", 101)));
    expect(failed).toMatchObject({ result: "fail", check: "tests", reason: "test command exited 101", exit_code: 101, failed: 1, failed_tests: ["t::a"] });
    expect(failed.log_sha256).toBe(sha256(failed.log));

    commit({ "tests/add.rs": UNIGNORED.replace("add(1, 2), 3", "add(2, 1), 3") });
    const reviewed = recordOf(gate());
    expect(reviewed).toMatchObject({ result: "review", changed_tests: ["test changed: +1 -2 tests/add.rs"] });
    expect(reviewed.log_sha256).toBe(sha256(reviewed.log));
    // Earlier logs are kept.
    expect(readFileSync(record.log, "utf8")).toBe(CARGO_OK);
  });

  test("has null test fields when the run stops before the tests", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    put("src/new.rs", "x");
    expect(recordOf(gate())).toMatchObject({
      result: "fail",
      check: "tree",
      command: null,
      exit_code: null,
      passed: null,
      failed: null,
      ignored: null,
      failed_tests: null,
      log: null,
      log_sha256: null,
    });
  });

  test("that cannot be written fails the gate", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    // The test command takes the record's name while the log is being written, so only the record write fails.
    const taken = actingTests(`const fs = require("node:fs");
      for (const f of fs.readdirSync(".git/gate")) if (f.endsWith(".log")) fs.writeFileSync(".git/gate/" + f.replace(/log$/, "json"), "x");`);
    const r = gate(taken);
    expectFail(r, "record", "cannot write the record", "tests: 3 passed");
    expect(r.stdout).not.toContain("record: /");
  });

  test("goes to the common git dir from a linked worktree and survives its removal", () => {
    commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED });
    const linked = join(dirname(repo), "linked");
    git("worktree", "add", "-q", "--detach", linked, "HEAD");
    const r = run(["--piece", "add", "--base", base, "--allow", "src", "--test-file", "tests/add.rs", "--tests", "3", "--", ...fakeTests(CARGO_OK)], linked, process.env);
    expect(r.code).toBe(0);
    git("worktree", "remove", "--force", linked);
    const record = recordOf(r);
    expect(record.worktree).toBe(linked);
    expect(record.log_sha256).toBe(sha256(record.log));
  });
});

describe("piece-gate tested code", () => {
  beforeEach(() => commit({ "src/lib.rs": DONE, "tests/add.rs": UNIGNORED }));

  test("fails tests that ran on another tree or a dirty copy, passes HEAD's tree", () => {
    const tree = git("rev-parse", "HEAD^{tree}");
    const other = git("rev-parse", `${base}^{tree}`);
    const remote = (...trees: string[]) => gate(fakeTests(CARGO_OK + trees.map((t) => `\nREMOTE name=add tree=${t}\n`).join("")));
    expect(remote(tree).code).toBe(0);
    for (const trees of [[other], ["dirty"], [""], [tree, other]]) expectFail(remote(...trees), "remote", "another tree than HEAD");
  });

  test("reads REMOTE lines from the evidence file, which a filter on the output cannot drop", () => {
    const left = (tree: string) =>
      gate(actingTests(`require("node:fs").appendFileSync(process.env.PIECE_GATE_EVIDENCE, "REMOTE name=add tree=${tree}\\n");`));
    const other = git("rev-parse", `${base}^{tree}`);
    const r = left(other);
    expectFail(r, "remote", "another tree than HEAD", other);
    expect(r.stdout).toContain("tree=");
    expect(recordOf(r).remote).toEqual([`REMOTE name=add tree=${other}`]);
    expect(left("dirty").code).toBe(1);
    const same = left(git("rev-parse", "HEAD^{tree}"));
    expect(same.code).toBe(0);
    expect(dirname(recordOf(same).log)).toBe(join(repo, ".git", "gate"));
  });

  test("fails when HEAD moved during the run", () => {
    const moved = actingTests(`require("node:child_process").spawnSync("git", ["commit", "--allow-empty", "-qm", "during"]);`);
    const before = git("rev-parse", "HEAD");
    const r = gate(moved);
    expectFail(r, "recheck", "tree changed during the run", "HEAD moved");
    expect(git("rev-parse", "HEAD")).not.toBe(before);
    expect(recordOf(r)).toMatchObject({ result: "fail", check: "recheck", head: before, passed: 3 });
  });

  test("fails a piece whose run broke although it exited 0 with enough tests passed", () => {
    const out = `running 3 tests\n${CARGO_OK}running 4 tests\nrunning 1 test\nrunning 1 test\n`;
    expectFail(gate(fakeTests(out)), "tests", "gave no result");
  });

  test("fails when the tree was edited during the run", () => {
    const edits = actingTests(`require("node:fs").writeFileSync("src/lib.rs", "x");`);
    expectFail(gate(edits), "recheck", "tree changed during the run", "src/lib.rs");
  });
});

describe("piece-gate --suite", () => {
  const FINISHED = DONE.replace("todo!() // piece: add-more", "a - b");
  const RUN = "running 3 tests\ntest t::old ... FAILED\ntest t::b ... ok\ntest t::c ... ok\ntest result: FAILED. 2 passed; 1 failed; 0 ignored\n";

  beforeEach(() => commit({ "src/lib.rs": FINISHED, "tests/add.rs": "// all tests on\n", ".kb/kb.jsonl": "piece: add todo!()\n" }));

  function suite(output = CARGO_OK, code = 0, known: string[] = [], tests = "2") {
    const flags = known.length ? ["--known-failing", ...known] : [];
    // The fake test command ignores --no-fail-fast; the gate wants to see it when cargo may have known failures.
    const command = [...fakeTests(output, code), ...(known.length ? ["--no-fail-fast"] : [])];
    return run(["--suite", "--base", base, "--tests", tests, ...flags, "--", ...command], repo, process.env);
  }

  function suiteFails(r: ReturnType<typeof gate>, check: string, ...parts: string[]): void {
    expect(r.code).toBe(1);
    expect(r.stdout.split("\n")[0]).toBe("GATE fail suite");
    expect(r.stdout).toContain(`check: ${check}:`);
    for (const p of parts) expect(r.stdout).toContain(p);
  }

  test("passes a whole branch without scope or signature checks and records it", () => {
    commit({ "other/file.rs": "pub fn x() {}\n" });
    const r = suite();
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n")[0]).toBe("GATE pass suite");
    expect(recordOf(r)).toMatchObject({ result: "pass", piece: null, passed: 3, changed_tests: null });
  });

  test("fails a marker or an unfinished line in any tracked file, and a dirty tree", () => {
    commit({ "docs/x.md": "// piece: other\n", "src/later.rs": "fn f() { unimplemented!() }\n" });
    suiteFails(suite(), "finished", "docs/x.md:1: // piece: other", "src/later.rs:1:");
    put("src/new.rs", "x");
    suiteFails(suite(), "tree", "src/new.rs");
  });

  test("fails a marker that was already in BASE", () => {
    commit({ "docs/old.md": "// piece: old\n" });
    base = git("rev-parse", "HEAD");
    commit({ "other.txt": "x\n" });
    suiteFails(suite(), "finished", "docs/old.md:1: // piece: old");
  });

  test("still fails a failing test or too few tests without --known-failing", () => {
    suiteFails(suite(RUN, 101), "tests", "exited 101", "failed: t::old");
    suiteFails(suite(CARGO_OK, 0, [], "4"), "tests", "need 4");
  });

  test("known failures give their own result and exit code, listed and recorded", () => {
    const r = suite(RUN, 101, ["t::old"]);
    expect(r.code).toBe(4);
    expect(r.stdout.split("\n").slice(0, 3)).toEqual(["GATE pass with known failures", "tests: 2 passed, 0 ignored (need 2)", "known failure: t::old"]);
    expect(recordOf(r)).toMatchObject({ result: "pass with known failures", exit_code: 101, failed: 1, known_failures: ["t::old"] });
  });

  test("lists every known failure, past the line limit", () => {
    const names = Array.from({ length: 20 }, (_, i) => `t::n${i}`);
    const out = `${names.map((n) => `test ${n} ... FAILED\n`).join("")}test result: FAILED. 2 passed; 20 failed; 0 ignored\n`;
    const r = suite(out, 101, names);
    expect(r.code).toBe(4);
    for (const n of names) expect(r.stdout.split("\n")).toContain(`known failure: ${n}`);
  });

  test("says when a known failure passes, and never exits 0 with --known-failing", () => {
    const r = suite(RUN, 101, ["t::old", "t::b", "t::gone"]);
    expect(r.code).toBe(4);
    expect(r.stdout).toContain("known failing test passed: t::b");
    expect(r.stdout).toContain("known failing test did not fail (passed or not run): t::gone");
    expect(recordOf(r).known_failures).toEqual(["t::old"]);
    const none = suite(CARGO_OK, 0, ["t::old"]);
    expect(none.code).toBe(4);
    expect(none.stdout.split("\n")[0]).toBe("GATE pass, --known-failing given, none failed");
    expect(recordOf(none).result).toBe("pass, --known-failing given, none failed");
  });

  test("fails a known failure plus one new failure", () => {
    const out = RUN.replace("test t::b ... ok", "test t::new ... FAILED").replace("2 passed; 1 failed", "1 passed; 2 failed");
    const r = suite(out, 101, ["t::old"], "1");
    suiteFails(r, "tests", "1 failed test(s) not in --known-failing", "failed: t::new");
    expect(r.stdout).not.toContain("failed: t::old");
    expect(recordOf(r)).toMatchObject({ result: "fail", failed_tests: ["t::old", "t::new"] });
  });

  test("fails when the named failures do not add up to the failed count", () => {
    // Two binaries with a test of the same name, or a failure the output does not name.
    suiteFails(suite(`${RUN}${RUN}`, 101, ["t::old"]), "tests", "2 test(s) failed but 1 named");
    suiteFails(suite(RUN.replace("1 failed", "2 failed"), 101, ["t::old"]), "tests", "2 test(s) failed but 1 named");
  });

  test("fails a known-failing name that also passed in the same run", () => {
    const second = "running 1 test\ntest t::old ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored\n";
    suiteFails(suite(`${RUN}${second}`, 101, ["t::old"]), "tests", "both failed and passed: t::old");
  });

  test("fails a run that broke outside the known failures", () => {
    const known = ["t::old"];
    suiteFails(suite(`${RUN}running 4 tests\nerror: test failed (signal: 11)\n`, 101, known), "tests", "gave no result");
    suiteFails(suite("(fail) t::old\n 2 pass\n 1 fail\n 1 error\n", 1, known), "tests", "errors outside the tests");
    suiteFails(suite(RUN, 124, known), "tests", "exited 124");
    suiteFails(suite(CARGO_OK, 101, known), "tests", "exited 101");
    suiteFails(suite("error: could not compile\n", 101, known), "tests", "exited 101");
  });

  test("fails a run that broke although it exited 0 with enough tests passed", () => {
    const ok = "running 3 tests\ntest result: ok. 3 passed; 0 failed; 0 ignored\n";
    suiteFails(suite(`${ok}running 4 tests\nerror: test failed (signal: 11)\n`), "tests", "gave no result");
    suiteFails(suite(" 3 pass\n 0 fail\n 1 error\n"), "tests", "errors outside the tests");
  });

  test("wants --no-fail-fast in a cargo command that has known failures", () => {
    const without = (output: string, code: number) =>
      run(["--suite", "--base", base, "--tests", "2", "--known-failing", "t::old", "--", ...fakeTests(output, code)], repo, process.env);
    suiteFails(without(RUN, 101), "tests", "add --no-fail-fast to the test command");
    suiteFails(without(CARGO_OK, 0), "tests", "add --no-fail-fast to the test command");
    // bun runs every file anyway.
    expect(without("(fail) t::old\n 2 pass\n 1 fail\n", 1).code).toBe(4);
  });

  test("counts instead of failing the markers and unfinished lines of --ignore-markers files", () => {
    commit({ "docs/x.md": "// piece: a\ntext\nunimplemented!()\n", "docs/y.md": "// piece: b\n" });
    const ignore = (...paths: string[]) =>
      run(["--suite", "--base", base, "--tests", "2", ...paths.flatMap((p) => ["--ignore-markers", p]), "--", ...fakeTests(CARGO_OK)], repo, process.env);
    const r = ignore("docs/x.md", "docs/y.md");
    const lines = ["ignored 2 marker lines in docs/x.md", "ignored 1 marker lines in docs/y.md"];
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n").slice(2, 4)).toEqual(lines);
    expect(recordOf(r).ignored_markers).toEqual(lines);
    const partly = ignore("docs/x.md");
    suiteFails(partly, "finished", "docs/y.md:1:", lines[0]!);
    expect(partly.stdout).not.toContain("docs/x.md:1:");
    put("untracked.md", "x");
    for (const path of ["docs", "docs/", ".", "untracked.md", "docs/*.md", "nope"]) expect(ignore(path).code).toBe(2);
  });

  test("exits 2 on flags that do not belong to the mode", () => {
    const ok = ["--suite", "--base", base, "--tests", "1"];
    const piece = ["--piece", "add", "--base", base, "--allow", "src", "--tests", "1"];
    for (const flags of [
      [...ok, "--piece", "add"],
      [...ok, "--allow", "src"],
      [...ok, "--test-file", "tests/add.rs"],
      [...ok, "--signature", "x"],
      [...ok, "--unfinished", "x"],
      [...ok, "--known-failing"],
      [...piece, "--known-failing", "t::old"],
      [...piece, "--ignore-markers", "src/lib.rs"],
    ]) {
      expect(run([...flags, "--", "true"], repo, process.env).code).toBe(2);
    }
  });
});
