import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";

export interface GateResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GateArgs {
  /** Whole-branch mode: no piece, scope, marker-deletion or signature checks. */
  suite: boolean;
  knownFailing: string[];
  /** Files whose marker and unfinished lines --suite counts instead of failing on. */
  ignoreMarkers: string[];
  /** "suite" in whole-branch mode. */
  piece: string;
  base: string;
  allow: string[];
  testFiles: string[];
  tests: number;
  unfinished: RegExp;
  signature: RegExp;
  command: string[];
}

const USAGE =
  "usage: piece-gate --piece NAME --base REF --allow PATH [--allow PATH...] [--test-file PATH...] --tests N [--unfinished REGEX] [--signature REGEX] -- TEST COMMAND\n" +
  "       piece-gate --suite --base REF --tests N [--known-failing NAME...] [--ignore-markers PATH...] -- TEST COMMAND";
const UNFINISHED = /\b(?:todo|unimplemented)!\(/;
const SIGNATURE = /^\s*(?:pub(?:\([^)]*\))? |export )/;
const MAX_LINES = 12;
const MAX_WIDTH = 200;

class UsageError extends Error {}

class Fail extends Error {
  constructor(
    public check: string,
    reason: string,
    public details: string[] = [],
  ) {
    super(reason);
  }
}

function repoPath(p: string): string {
  const n = posix.normalize(p).replace(/\/+$/, "");
  if (!p || posix.isAbsolute(n) || n === ".." || n.startsWith("../")) throw new UsageError(`path must be inside the repo, relative to its root: ${p}`);
  return n;
}

function regex(source: string): RegExp {
  try {
    return new RegExp(source);
  } catch {
    throw new UsageError(`invalid regex: ${source}`);
  }
}

export function parseGateArgs(argv: string[]): GateArgs {
  const split = argv.indexOf("--");
  if (split < 0 || split === argv.length - 1) throw new UsageError("missing -- TEST COMMAND");
  const one = new Map<string, string>();
  const allow: string[] = [];
  const testFiles: string[] = [];
  const knownFailing: string[] = [];
  const ignoreMarkers: string[] = [];
  let suite = false;
  for (let i = 0; i < split; i++) {
    const flag = argv[i]!;
    if (flag === "--suite") {
      suite = true;
      continue;
    }
    if (!["--piece", "--base", "--allow", "--test-file", "--tests", "--unfinished", "--signature", "--known-failing", "--ignore-markers"].includes(flag)) {
      throw new UsageError(`unknown argument: ${flag}`);
    }
    const value = i + 1 < split ? argv[++i]! : "";
    if (!value) throw new UsageError(`${flag} needs a value`);
    if (flag === "--allow") allow.push(repoPath(value));
    else if (flag === "--test-file") testFiles.push(repoPath(value));
    else if (flag === "--ignore-markers") ignoreMarkers.push(repoPath(value));
    else if (flag === "--known-failing") {
      knownFailing.push(value);
      while (i + 1 < split && !argv[i + 1]!.startsWith("--")) knownFailing.push(argv[++i]!);
    } else if (one.has(flag)) throw new UsageError(`${flag} given twice`);
    else one.set(flag, value);
  }
  const given = [...one.keys(), ...(allow.length ? ["--allow"] : []), ...(testFiles.length ? ["--test-file"] : [])];
  if (knownFailing.length) given.push("--known-failing");
  if (ignoreMarkers.length) given.push("--ignore-markers");
  const wrong = given.find((f) =>
    suite ? ["--piece", "--allow", "--test-file", "--unfinished", "--signature"].includes(f) : ["--known-failing", "--ignore-markers"].includes(f),
  );
  if (wrong) throw new UsageError(`${wrong} ${suite ? "cannot be used with" : "needs"} --suite`);
  const need = (flag: string) => {
    const v = one.get(flag);
    if (v === undefined) throw new UsageError(`${flag} is required`);
    return v;
  };
  const piece = suite ? "suite" : need("--piece");
  if (!/^[A-Za-z0-9_-]+$/.test(piece)) throw new UsageError("--piece may only hold letters, digits, - and _");
  const base = need("--base");
  if (base.startsWith("-")) throw new UsageError(`invalid --base: ${base}`);
  const tests = need("--tests");
  if (!/^[1-9]\d*$/.test(tests)) throw new UsageError("--tests must be a whole number, 1 or more");
  if (!suite && !allow.length) throw new UsageError("--allow is required");
  const unfinished = one.get("--unfinished");
  const signature = one.get("--signature");
  return {
    suite,
    knownFailing: [...new Set(knownFailing)],
    ignoreMarkers: [...new Set(ignoreMarkers)],
    piece,
    base,
    allow,
    testFiles,
    tests: Number(tests),
    unfinished: unfinished ? regex(unfinished) : UNFINISHED,
    signature: signature ? regex(signature) : SIGNATURE,
    command: argv.slice(split + 1),
  };
}

type Env = Record<string, string | undefined>;

/** Runs a read-only git command without a shell. */
function git(cwd: string, env: Env, args: string[], okCodes: number[] = [0]): { code: number; out: string } {
  const r = spawnSync("git", ["--no-optional-locks", "--literal-pathspecs", "--no-replace-objects", ...args], {
    cwd,
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  const code = r.status ?? -1;
  if (r.error || !okCodes.includes(code)) {
    throw new Fail("git", `git ${args[0]} failed: ${r.error?.message ?? r.stderr.trim().split("\n")[0]}`);
  }
  return { code, out: r.stdout };
}

interface Change {
  path: string;
  status: string;
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
}

function changes(root: string, env: Env, base: string, head: string): Change[] {
  const parts = git(root, env, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none", base, head, "--"]).out.split("\0");
  const out: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode, oldSha, newSha, status] = parts[i]!.slice(1).split(" ") as [string, string, string, string, string];
    out.push({ path: parts[i + 1]!, status, oldMode, newMode, oldSha, newSha });
  }
  return out;
}

/** File content as lines; a missing side or a submodule has none. */
function blobLines(root: string, env: Env, mode: string, sha: string): string[] {
  if (mode === "000000" || mode === "160000") return [];
  return git(root, env, ["cat-file", "blob", sha]).out.split("\n");
}

function checkClean(root: string, env: Env): void {
  const status = git(root, env, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"]).out;
  const dirty = status
    .split("\0")
    .filter(Boolean)
    .filter((e) => !(e.startsWith("?? ") && (e.startsWith(".kb/", 3) || e.startsWith(".orchestrate/", 3))));
  // assume-unchanged (lower-case tag) and skip-worktree (S) hide edits from git status.
  const hidden = git(root, env, ["ls-files", "-v", "-z"])
    .out.split("\0")
    .filter((e) => /^[a-zS] /.test(e) && existsSync(join(root, e.slice(2))))
    .map((e) => `hidden from git status: ${e.slice(2)}`);
  const all = [...dirty, ...hidden];
  if (all.length) throw new Fail("tree", `${all.length} uncommitted or hidden file(s)`, all);
}

function checkScope(list: Change[], a: GateArgs): void {
  if (!list.length) throw new Fail("scope", "no changes between BASE and HEAD");
  const allowed = (p: string) => a.testFiles.includes(p) || a.allow.some((d) => d === "." || p === d || p.startsWith(`${d}/`));
  const out = list.filter((c) => !allowed(c.path)).map((c) => c.path);
  if (out.length) throw new Fail("scope", `${out.length} file(s) outside --allow`, out);
}

/** Marker lines that hold no code: a Rust ignore attribute, a comment, or bun's `true ||` inside skipIf. */
function deletable(line: string, piece: string): boolean {
  return (
    new RegExp(`^\\s*#\\[ignore\\s*=\\s*"piece: ${piece}"\\]\\s*$`).test(line) ||
    /^\s*(?:\/\/.*|\/\*(?:(?!\*\/).)*\*\/\s*)$/.test(line) ||
    new RegExp(`^\\s*true \\|\\| // piece: ${piece}\\s*$`).test(line)
  );
}

/** True when HEAD equals BASE minus some whole lines that carry this piece's marker and no code. */
function onlyMarkersDeleted(root: string, env: Env, c: Change, piece: string, marker: RegExp): boolean {
  if (c.status !== "M" || c.oldMode !== c.newMode) return false;
  const before = blobLines(root, env, c.oldMode, c.oldSha);
  const after = blobLines(root, env, c.newMode, c.newSha);
  let j = 0;
  for (const line of before) {
    if (j < after.length && line === after[j]) j++;
    else if (!marker.test(line) || !deletable(line, piece)) return false;
  }
  return j === after.length;
}

/** One line for each test file with more than marker deletions: somebody has to read that change. */
function testChanges(root: string, env: Env, base: string, head: string, list: Change[], a: GateArgs, marker: RegExp): string[] {
  return list
    .filter((c) => a.testFiles.includes(c.path) && !onlyMarkersDeleted(root, env, c, a.piece, marker))
    .map((c) => {
      const stat = git(root, env, ["diff", "--numstat", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", base, head, "--", c.path]).out;
      const [added, removed] = stat.split("\t");
      return `test changed: +${added} -${removed} ${c.path}`;
    });
}

/** Compares the signature lines of each file as a multiset, so a move within the file is no change. */
function checkSignatures(root: string, env: Env, list: Change[], a: GateArgs, warnings: string[]): void {
  const gone: string[] = [];
  for (const c of list.filter((c) => !a.testFiles.includes(c.path))) {
    const count = new Map<string, number>();
    for (const l of blobLines(root, env, c.oldMode, c.oldSha)) if (a.signature.test(l)) count.set(l, (count.get(l) ?? 0) + 1);
    for (const l of blobLines(root, env, c.newMode, c.newSha)) {
      if (!a.signature.test(l)) continue;
      const n = count.get(l) ?? 0;
      if (n > 0) count.set(l, n - 1);
      else warnings.push(`new signature ${c.path}: ${l.trim()}`);
    }
    for (const [l, n] of count) if (n > 0) gone.push(`${c.path}: ${l.trim()}`);
  }
  if (gone.length) throw new Fail("signatures", `${gone.length} signature line(s) removed or altered`, gone);
}

function checkFinished(root: string, env: Env, base: string, head: string, list: Change[], a: GateArgs): void {
  const found = git(root, env, ["grep", "-n", "-I", "--no-color", "-E", `piece: ${a.piece}([^A-Za-z0-9_-]|$)`, head, "--"], [0, 1]);
  // The knowledge base may quote markers.
  const hits = found.out
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(head.length + 1))
    .filter((l) => !l.startsWith(".kb/"));
  if (hits.length) {
    throw new Fail("finished", `"piece: ${a.piece}" still in ${hits.length} line(s)`, hits);
  }
  const todo: string[] = [];
  for (const c of list) {
    const diff = git(root, env, ["diff", "-U0", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", base, head, "--", c.path]).out;
    let hunk = false;
    for (const line of diff.split("\n")) {
      if (line.startsWith("@@")) hunk = true;
      else if (line.startsWith("diff --git ")) hunk = false;
      else if (hunk && line.startsWith("+") && a.unfinished.test(line.slice(1))) todo.push(`${c.path}: ${line.slice(1).trim()}`);
    }
  }
  if (todo.length) throw new Fail("finished", `${todo.length} unfinished line(s) added`, todo);
}

/**
 * Whole-branch mode: no piece marker and no unfinished line in any tracked file of HEAD.
 * Those in an --ignore-markers file are counted into `listed` instead.
 */
function checkWholeTree(root: string, env: Env, head: string, ignore: string[], listed: string[]): string[] {
  const found = git(root, env, ["grep", "-n", "-z", "-I", "--no-color", "-E", "piece: [A-Za-z0-9_-]|(todo|unimplemented)!\\(", head, "--"], [0, 1]);
  const hits: string[] = [];
  const ignored = new Map(ignore.map((p) => [p, 0]));
  for (const line of found.out.split("\n")) {
    const [name, number, ...text] = line.split("\0");
    if (!number) continue;
    const path = name!.slice(head.length + 1);
    const content = text.join("\0");
    if (path.startsWith(".kb/")) continue;
    if (!/piece: [A-Za-z0-9_-]/.test(content) && !UNFINISHED.test(content)) continue;
    const count = ignored.get(path);
    if (count === undefined) hits.push(`${path}:${number}: ${content.trim()}`);
    else ignored.set(path, count + 1);
  }
  const counted = [...ignored].map(([path, n]) => `ignored ${n} marker lines in ${path}`);
  listed.push(...counted);
  if (hits.length) throw new Fail("finished", `${hits.length} piece marker or unfinished line(s) in tracked files`, hits);
  return counted;
}

export interface TestCount {
  found: boolean;
  passed: number;
  failed: number;
  ignored: number;
  names: string[];
}

/** Reads cargo and bun test summaries, summed over every one in the output. */
export function countTests(output: string): TestCount {
  const text = plain(output);
  const t: TestCount = { found: false, passed: 0, failed: 0, ignored: 0, names: [] };
  for (const m of text.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/gm)) {
    t.found = true;
    t.passed += Number(m[1]);
    t.failed += Number(m[2]);
    t.ignored += Number(m[3]);
  }
  // bun: " N pass", optional " N skip" / " N todo", then " N fail".
  for (const m of text.matchAll(/^ *(\d+) pass\n((?: *\d+ (?:skip|todo)\n)*) *(\d+) fail$/gm)) {
    t.found = true;
    t.passed += Number(m[1]);
    t.failed += Number(m[3]);
    for (const s of m[2]!.matchAll(/\d+/g)) t.ignored += Number(s[0]);
  }
  const names = [
    ...[...text.matchAll(/^test (.+) \.\.\. FAILED$/gm)].map((m) => m[1]!),
    ...[...text.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+ ?[mu]?s\])?$/gm)].map((m) => m[1]!),
  ];
  t.names = [...new Set(names)];
  return t;
}

const plain = (output: string) => output.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, "");

/** What `<git common dir>/gate/*.json` holds. The test fields stay null when the run stops before the tests. */
export interface GateRecord {
  result: "pass" | "review" | "pass with known failures" | "pass, --known-failing given, none failed" | "fail";
  check: string | null;
  reason: string | null;
  piece: string | null;
  base: string | null;
  head: string | null;
  tree: string | null;
  worktree: string;
  args: string[];
  command: string[] | null;
  exit_code: number | null;
  signal: string | null;
  passed: number | null;
  failed: number | null;
  ignored: number | null;
  failed_tests: string[] | null;
  known_failures: string[] | null;
  ignored_markers: string[] | null;
  changed_tests: string[] | null;
  started: string;
  finished: string;
  log: string | null;
  log_sha256: string | null;
  /** The REMOTE lines of the output and of the evidence file. */
  remote: string[] | null;
}

/** Creates `<dir>/<stem><ext>` without overwriting anything, adding -2, -3, ... to the stem if needed. */
function create(dir: string, stem: string, ext: string): { path: string; fd: number } {
  mkdirSync(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const base = join(dir, n === 1 ? stem : `${stem}-${n}`);
    // A log and its record share a stem, so a new log must not take the stem of an older record.
    if (ext === ".log" && existsSync(`${base}.json`)) continue;
    try {
      return { path: `${base}${ext}`, fd: openSync(`${base}${ext}`, "wx") };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/**
 * Runs the test command into a log beside the record and fills the record's test fields.
 * PIECE_GATE_EVIDENCE names a file where a runner can leave lines that a filter on the output cannot drop.
 */
function runTests(cwd: string, env: Env, a: GateArgs, dir: string, stem: string, record: GateRecord): { output: string; error?: Error } {
  const log = create(dir, stem, ".log");
  const [bin, ...args] = a.command as [string, ...string[]];
  const evidence = log.path.replace(/\.log$/, ".evidence");
  writeFileSync(evidence, "");
  const r = spawnSync(bin, args, {
    cwd,
    env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0", CARGO_TERM_COLOR: "never", PIECE_GATE_EVIDENCE: evidence } as NodeJS.ProcessEnv,
    stdio: ["ignore", log.fd, log.fd],
  });
  closeSync(log.fd);
  const bytes = readFileSync(log.path);
  const output = bytes.toString("utf8");
  const t = countTests(output);
  Object.assign(record, {
    command: a.command,
    exit_code: r.status,
    signal: r.signal,
    passed: t.found ? t.passed : null,
    failed: t.found ? t.failed : null,
    ignored: t.found ? t.ignored : null,
    failed_tests: t.names,
    log: log.path,
    log_sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const lines = `${output}\n${readFileSync(evidence, "utf8")}`;
  record.remote = [...new Set([...plain(lines).matchAll(/^REMOTE name=.*$/gm)].map((m) => m[0]))];
  return { output, error: r.error };
}

/** A `REMOTE name=NAME tree=HASH` line says which tree the tests saw; it has to be HEAD's. */
function checkRemote(lines: string[], tree: string): void {
  const other = lines.filter((l) => !l.endsWith(` tree=${tree}`));
  if (other.length) throw new Fail("remote", "the tests ran on another tree than HEAD", other);
}

function summary(a: GateArgs, record: GateRecord): string {
  return record.passed === null
    ? `tests: no count found (need ${a.tests})`
    : `tests: ${record.passed} passed, ${record.ignored} ignored (need ${a.tests})`;
}

/**
 * Why the run's failures cannot all be put down to --known-failing, or "" if they can.
 * The exit code is not 0 when a test fails, so the counts and names have to carry the verdict.
 */
function unexplained(output: string, a: GateArgs, record: GateRecord): string {
  const text = plain(output);
  const names = record.failed_tests!;
  const other = names.filter((n) => !a.knownFailing.includes(n));
  if (other.length) return `${other.length} failed test(s) not in --known-failing`;
  if (names.length !== record.failed) return `${record.failed} test(s) failed but ${names.length} named`;
  const passed = passedNames(output);
  const both = a.knownFailing.filter((n) => names.includes(n) && passed.has(n));
  if (both.length) return `known-failing name both failed and passed: ${both.join(", ")}`;
  return "";
}

/** Signs that part of the run broke without showing up in the counts, or "" if there are none. */
function crashed(output: string): string {
  const text = plain(output);
  const started = text.match(/^running \d+ tests?$/gm)?.length ?? 0;
  if (started > (text.match(/^test result: /gm)?.length ?? 0)) return "a test binary started and gave no result";
  if (/^ *[1-9]\d* errors?$/m.test(text)) return "the test run reports errors outside the tests";
  return "";
}

/** With known failures, cargo has to be told to go on after them, or later test binaries never run. */
function stopsEarly(output: string, a: GateArgs): string {
  if (!a.knownFailing.length || !/^(?:running \d+ tests?$|test result: )/m.test(plain(output))) return "";
  if (a.command.join(" ").includes("--no-fail-fast")) return "";
  return "cargo stops at the first failing test binary: add --no-fail-fast to the test command";
}

function judgeTests(run: { output: string; error?: Error }, a: GateArgs, record: GateRecord): void {
  const { exit_code: code, signal, failed, passed } = record;
  const known = a.knownFailing.length > 0 && !!failed;
  let reason = "";
  if (run.error) reason = `cannot run ${a.command[0]}: ${run.error.message}`;
  // 124 and up: timeout, command not run, killed, lost ssh connection.
  else if (signal || (code !== 0 && (!known || code! >= 124))) reason = `test command ${signal ? `killed by ${signal}` : `exited ${code}`}`;
  else if (passed === null) reason = "no test count in the output (cargo or bun)";
  else reason = crashed(run.output) || stopsEarly(run.output, a) || (known ? unexplained(run.output, a, record) : failed! > 0 ? `${failed} test(s) failed` : "");
  if (!reason && passed! < a.tests) reason = `only ${passed} test(s) passed, need ${a.tests}`;
  if (!reason) return;
  const names = record.failed_tests!.filter((n) => !a.knownFailing.includes(n));
  throw new Fail("tests", reason, [summary(a, record), ...names.map((n) => `failed: ${n}`), `log: ${record.log}`]);
}

/** The names cargo and bun report as passed. */
function passedNames(output: string): Set<string> {
  const text = plain(output);
  return new Set([
    ...[...text.matchAll(/^test (.+) \.\.\. ok$/gm)].map((m) => m[1]!),
    ...[...text.matchAll(/^\(pass\) (.+?)(?: \[[\d.]+ ?[mu]?s\])?$/gm)].map((m) => m[1]!),
  ]);
}

/** Every known failure that failed, and every one that did not. */
function knownLines(output: string, a: GateArgs, record: GateRecord): string[] {
  const passed = passedNames(output);
  return a.knownFailing.map((n) => {
    if (record.failed_tests!.includes(n)) return `known failure: ${n}`;
    return passed.has(n) ? `known failing test passed: ${n}` : `known failing test did not fail (passed or not run): ${n}`;
  });
}

const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, " ");
const clean = (s: string) => {
  const one = oneLine(s);
  return one.length > MAX_WIDTH ? `${one.slice(0, MAX_WIDTH - 3)}...` : one;
};

/** At most `max` lines; the last one says how many were left out. */
function cap(lines: string[], max: number): string[] {
  return lines.length <= max ? lines : [...lines.slice(0, max - 1), `(+${lines.length - max + 1} more)`];
}

/** At most MAX_LINES lines, except that no `listed` line (known failure, ignored markers) is ever left out. The record path is the last one. */
function report(title: string, warnings: string[], changed: string[], tests: string, listed: string[], record: string, fail?: Fail): string {
  const head = [title];
  if (fail) head.push(`check: ${fail.check}: ${fail.message}`);
  if (tests) head.push(tests);
  const max = MAX_LINES - (record ? 1 : 0);
  const warn = cap(warnings.map((w) => `warning: ${w}`), fail ? 2 : 3);
  let details = fail?.details ?? [];
  // The summary and log path of a test failure always survive the cap.
  if (fail?.check === "tests") {
    head.push(details[0]!, details[details.length - 1]!);
    details = details.slice(1, -1);
  }
  // A failure keeps room for its details; a review has nothing else to show.
  const tail = cap(changed, fail ? 3 : max - head.length - warn.length);
  const room = Math.max(1, max - head.length - tail.length - warn.length);
  const lines = [...head, ...listed, ...cap(details, room).map((d) => `  ${d}`), ...tail, ...warn].map(clean);
  // Not shortened: a cut path leads nowhere.
  if (record) lines.push(oneLine(`record: ${record}`));
  return lines.join("\n");
}

export function run(argv: string[], cwd: string, env: Env): GateResult {
  const usage = (message: string): GateResult => ({ code: 2, stdout: "", stderr: `piece-gate: ${message}\n${USAGE}` });
  let a: GateArgs;
  try {
    a = parseGateArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) return usage(e.message);
    throw e;
  }
  const started = new Date().toISOString();
  const stem = `${started.replace(/[-:]/g, "")}-${a.piece}`;
  const warnings: string[] = [];
  let changed: string[] = [];
  let tests = "";
  const listed: string[] = [];
  let fail: Fail | undefined;
  let dir = "";
  const record: GateRecord = {
    result: "fail",
    check: null,
    reason: null,
    piece: a.suite ? null : a.piece,
    base: null,
    head: null,
    tree: null,
    worktree: "",
    args: argv,
    command: null,
    exit_code: null,
    signal: null,
    passed: null,
    failed: null,
    ignored: null,
    failed_tests: null,
    known_failures: null,
    ignored_markers: null,
    changed_tests: null,
    started,
    finished: "",
    log: null,
    log_sha256: null,
    remote: null,
  };
  try {
    const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, env: env as NodeJS.ProcessEnv, encoding: "utf8" });
    if (top.status !== 0) return usage("not inside a git work tree");
    const root = top.stdout.replace(/\n$/, "");
    record.worktree = root;
    dir = join(git(root, env, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).out.replace(/\n$/, ""), "gate");
    const commit = (ref: string) => git(root, env, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], [0, 1]).out.trim();
    const base = commit(a.base);
    if (!base) return usage(`unknown --base: ${a.base}`);
    record.base = base;
    // A mistyped test file would otherwise count as an ordinary, editable file.
    for (const f of a.testFiles) {
      if (!git(root, env, ["ls-tree", "-z", base, "--", f]).out.includes(" blob ")) return usage(`--test-file is not a file in BASE: ${f}`);
    }
    const head = commit("HEAD");
    const tree = git(root, env, ["rev-parse", "--verify", `${head}^{tree}`]).out.trim();
    record.head = head;
    record.tree = tree;

    if (a.suite) {
      for (const f of a.ignoreMarkers) {
        const entries = git(root, env, ["ls-tree", "-z", head, "--", f]).out.split("\0");
        if (!entries.some((e) => e.includes(" blob ") && e.endsWith(`\t${f}`))) return usage(`--ignore-markers is not a tracked file: ${f}`);
      }
      checkClean(root, env);
      record.ignored_markers = checkWholeTree(root, env, head, a.ignoreMarkers, listed);
    } else {
      const marker = new RegExp(`piece: ${a.piece}(?![A-Za-z0-9_-])`);
      // Read first, so that a failure of any later check still names them.
      const list = changes(root, env, base, head);
      changed = testChanges(root, env, base, head, list, a, marker);
      record.changed_tests = changed;
      checkClean(root, env);
      if (head === base) throw new Fail("scope", "HEAD equals BASE");
      checkScope(list, a);
      checkSignatures(root, env, list, a, warnings);
      checkFinished(root, env, base, head, list, a);
    }

    const ran = runTests(cwd, env, a, dir, stem, record);
    // The results only count for the commit that was checked before them.
    try {
      if (commit("HEAD") !== head) throw new Fail("recheck", "HEAD moved");
      checkClean(root, env);
    } catch (e) {
      const why = e as Fail;
      throw new Fail("recheck", "tree changed during the run", why.details?.length ? why.details : [why.message]);
    }
    checkRemote(record.remote!, tree);
    if (a.knownFailing.length) {
      listed.push(...knownLines(ran.output, a, record));
      record.known_failures = a.knownFailing.filter((n) => record.failed_tests!.includes(n));
    }
    judgeTests(ran, a, record);
    tests = summary(a, record);
  } catch (e) {
    fail = e instanceof Fail ? e : new Fail("error", (e as Error).message);
  }

  const withKnown = record.known_failures?.length ? "pass with known failures" : "pass, --known-failing given, none failed";
  record.result = fail ? "fail" : a.knownFailing.length ? withKnown : changed.length ? "review" : "pass";
  record.check = fail?.check ?? null;
  record.reason = fail?.message ?? null;
  record.finished = new Date().toISOString();
  let path = "";
  try {
    if (!dir) throw new Error("no git common dir");
    if (record.log) {
      path = record.log.replace(/\.log$/, ".json");
      writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    } else {
      const file = create(dir, stem, ".json");
      path = file.path;
      writeFileSync(file.fd, `${JSON.stringify(record, null, 2)}\n`);
      closeSync(file.fd);
    }
  } catch (e) {
    // No pass without a record of it.
    path = "";
    fail ??= new Fail("record", `cannot write the record: ${(e as Error).message}`);
  }
  const code = fail ? 1 : a.knownFailing.length ? 4 : changed.length ? 3 : 0;
  const title = fail || !a.knownFailing.length ? `GATE ${fail ? "fail" : changed.length ? "review" : "pass"} ${a.piece}` : `GATE ${withKnown}`;
  return { code, stdout: report(title, warnings, changed, tests, listed, path, fail), stderr: "" };
}
