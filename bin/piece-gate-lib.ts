import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

export interface GateResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GateArgs {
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
  "usage: piece-gate --piece NAME --base REF --allow PATH [--allow PATH...] [--test-file PATH...] --tests N [--unfinished REGEX] [--signature REGEX] -- TEST COMMAND";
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
  for (let i = 0; i < split; i += 2) {
    const flag = argv[i]!;
    const value = i + 1 < split ? argv[i + 1]! : "";
    if (!["--piece", "--base", "--allow", "--test-file", "--tests", "--unfinished", "--signature"].includes(flag)) {
      throw new UsageError(`unknown argument: ${flag}`);
    }
    if (!value) throw new UsageError(`${flag} needs a value`);
    if (flag === "--allow") allow.push(repoPath(value));
    else if (flag === "--test-file") testFiles.push(repoPath(value));
    else if (one.has(flag)) throw new UsageError(`${flag} given twice`);
    else one.set(flag, value);
  }
  const need = (flag: string) => {
    const v = one.get(flag);
    if (v === undefined) throw new UsageError(`${flag} is required`);
    return v;
  };
  const piece = need("--piece");
  if (!/^[A-Za-z0-9_-]+$/.test(piece)) throw new UsageError("--piece may only hold letters, digits, - and _");
  const base = need("--base");
  if (base.startsWith("-")) throw new UsageError(`invalid --base: ${base}`);
  const tests = need("--tests");
  if (!/^[1-9]\d*$/.test(tests)) throw new UsageError("--tests must be a whole number, 1 or more");
  if (!allow.length) throw new UsageError("--allow is required");
  const unfinished = one.get("--unfinished");
  const signature = one.get("--signature");
  return {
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

export interface TestCount {
  found: boolean;
  passed: number;
  failed: number;
  ignored: number;
  names: string[];
}

/** Reads cargo and bun test summaries, summed over every one in the output. */
export function countTests(output: string): TestCount {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, "");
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

function checkTests(cwd: string, env: Env, a: GateArgs): string {
  const dir = mkdtempSync(join(tmpdir(), "piece-gate-"));
  const log = join(dir, "test.log");
  const fd = openSync(log, "w");
  const [bin, ...args] = a.command as [string, ...string[]];
  const r = spawnSync(bin, args, {
    cwd,
    env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0", CARGO_TERM_COLOR: "never" } as NodeJS.ProcessEnv,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  const t = countTests(readFileSync(log, "utf8"));
  const summary = t.found ? `tests: ${t.passed} passed, ${t.ignored} ignored (need ${a.tests})` : `tests: no count found (need ${a.tests})`;
  let reason = "";
  if (r.error) reason = `cannot run ${bin}: ${r.error.message}`;
  else if (r.status !== 0) reason = `test command ${r.signal ? `killed by ${r.signal}` : `exited ${r.status}`}`;
  else if (!t.found) reason = "no test count in the output (cargo or bun)";
  else if (t.failed > 0) reason = `${t.failed} test(s) failed`;
  else if (t.passed < a.tests) reason = `only ${t.passed} test(s) passed, need ${a.tests}`;
  if (!reason) {
    rmSync(dir, { recursive: true, force: true });
    return summary;
  }
  throw new Fail("tests", reason, [summary, ...t.names.map((n) => `failed: ${n}`), `log: ${log}`]);
}

const clean = (s: string) => {
  const one = s.replace(/[\x00-\x1f\x7f]/g, " ");
  return one.length > MAX_WIDTH ? `${one.slice(0, MAX_WIDTH - 3)}...` : one;
};

/** At most `max` lines; the last one says how many were left out. */
function cap(lines: string[], max: number): string[] {
  return lines.length <= max ? lines : [...lines.slice(0, max - 1), `(+${lines.length - max + 1} more)`];
}

function report(piece: string, warnings: string[], changed: string[], tests: string, fail?: Fail): string {
  const head = [`GATE ${fail ? "fail" : changed.length ? "review" : "pass"} ${piece}`];
  if (fail) head.push(`check: ${fail.check}: ${fail.message}`);
  if (tests) head.push(tests);
  const warn = cap(warnings.map((w) => `warning: ${w}`), 3);
  let details = fail?.details ?? [];
  // The summary and log path of a test failure always survive the cap.
  if (fail?.check === "tests") {
    head.push(details[0]!, details[details.length - 1]!);
    details = details.slice(1, -1);
  }
  // A failure keeps room for its details; a review has nothing else to show.
  const tail = cap(changed, fail ? 3 : MAX_LINES - head.length - warn.length);
  const room = MAX_LINES - head.length - tail.length - warn.length;
  return [...head, ...cap(details, room).map((d) => `  ${d}`), ...tail, ...warn].map(clean).join("\n");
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
  const warnings: string[] = [];
  let changed: string[] = [];
  try {
    const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, env: env as NodeJS.ProcessEnv, encoding: "utf8" });
    if (top.status !== 0) return usage("not inside a git work tree");
    const root = top.stdout.replace(/\n$/, "");
    const commit = (ref: string) => git(root, env, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], [0, 1]).out.trim();
    const base = commit(a.base);
    if (!base) return usage(`unknown --base: ${a.base}`);
    // A mistyped test file would otherwise count as an ordinary, editable file.
    for (const f of a.testFiles) {
      if (!git(root, env, ["ls-tree", "-z", base, "--", f]).out.includes(" blob ")) return usage(`--test-file is not a file in BASE: ${f}`);
    }
    const head = commit("HEAD");
    const marker = new RegExp(`piece: ${a.piece}(?![A-Za-z0-9_-])`);

    // Read first, so that a failure of any later check still names them.
    const list = changes(root, env, base, head);
    changed = testChanges(root, env, base, head, list, a, marker);
    checkClean(root, env);
    if (head === base) throw new Fail("scope", "HEAD equals BASE");
    checkScope(list, a);
    checkSignatures(root, env, list, a, warnings);
    checkFinished(root, env, base, head, list, a);
    const tests = checkTests(cwd, env, a);
    return { code: changed.length ? 3 : 0, stdout: report(a.piece, warnings, changed, tests), stderr: "" };
  } catch (e) {
    const fail = e instanceof Fail ? e : new Fail("error", (e as Error).message);
    return { code: 1, stdout: report(a.piece, warnings, changed, "", fail), stderr: "" };
  }
}
