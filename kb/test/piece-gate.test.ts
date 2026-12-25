import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
