#!/usr/bin/env bun
// Orchestrator-mode guard (Claude Code hook). One script, four registrations:
//   PostToolUse(Skill)   the `orchestrate` skill was loaded      -> mode ON for this session
//   UserPromptSubmit     the user typed `/orchestrate`            -> mode ON  (also covers slash-command use)
//                        the user typed `/orchestrate-off`        -> mode OFF for this session
//   PreToolUse           Edit|Write|MultiEdit|NotebookEdit|Bash   -> deny file writes in the MAIN session
//                        Agent|SendMessage                        -> deny worker jobs over the size limits
//   PreToolUse in a coder or typist          Edit|Write|MultiEdit|Bash -> deny the call that writes too many new tests
// Hook input carries agent_id only when the call happens inside a subagent; subagents are otherwise unaffected.
// State: ~/.kb/state/orchestrate/<session_id> holds an ISO timestamp while the mode is on.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  prompt?: string;
  scratchpad_dir?: string;
  transcript_path?: string;
  cwd?: string;
}

export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function stateDir(): string {
  return join(process.env.KB_HOME || join(homedir(), ".kb"), "state", "orchestrate");
}

function stateFile(sessionId: string | undefined, dir: string): string | null {
  return sessionId && /^[\w.-]+$/.test(sessionId) ? join(dir, sessionId) : null;
}

export function isOn(sessionId: string | undefined, dir: string = stateDir()): boolean {
  const f = stateFile(sessionId, dir);
  return !!f && existsSync(f);
}

export function setOn(sessionId: string | undefined, on: boolean, dir: string = stateDir()): void {
  const f = stateFile(sessionId, dir);
  if (!f) return;
  if (on) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, new Date().toISOString());
  } else rmSync(f, { force: true });
}

export const DENY_EDIT =
  "Orchestrator mode is on: the main session does not edit files. Delegate the change with `work-run` (pick the provider with `work-run --suggest KIND`) or a worker subagent. Only the user can turn this off with /orchestrate-off.";
export const DENY_SHELL =
  "Orchestrator mode is on: shell writes to project files are not allowed in the main session (writes under /tmp, $TMPDIR and the session scratchpad are fine). Delegate the change with `work-run` (pick the provider with `work-run --suggest KIND`) or a worker subagent. Only the user can turn this off with /orchestrate-off.";

// ---- size limits for worker jobs ---------------------------------------------------------------

export const LIMITS = {
  /** A job with this many new tests or more is too big for the agent. */
  refuseTestsAt: { coder: 15, "general-purpose": 15, typist: 13 },
  typistFiles: 1,
  /** A follow-up message longer than this is a new job and needs a SIZE line. */
  messageChars: 1000,
  /** How much of a worker's log is read to find its brief. */
  logHeadBytes: 4_000_000,
};

type Worker = keyof typeof LIMITS.refuseTestsAt;
const isWorker = (t: unknown): t is Worker => typeof t === "string" && Object.hasOwn(LIMITS.refuseTestsAt, t);

const SIZE = /SIZE:[ \t]*tests=(\d+|\?)[ \t]+files=(\d+)/;
/** At the start of a line or right after the SIZE entry, so that a brief which only quotes the form does not count. */
const SPLIT = /(?:^|files=\d+[.;,]?)[ \t]*SPLIT:[ \t]*no,[ \t]*(\S.*)/m;

/** What the SIZE line of a brief or message gets wrong for this agent, else null. */
function sizeProblem(type: Worker, text: string): string | null {
  const size = SIZE.exec(text);
  if (!size) return `This ${type} job has no size line. Add \`SIZE: tests=N files=M\` (N = new tests, ? if unknown) and send it again.`;
  const [, tests, files] = size;
  const at = LIMITS.refuseTestsAt[type];
  const tooMany = tests === "?" || Number(tests) >= at;
  if (type === "typist") {
    if (tooMany) return `SIZE says tests=${tests}, and a typist takes at most ${at - 1} new tests. Split the job over several typists.`;
    if (Number(files) > LIMITS.typistFiles) return `SIZE says files=${files}, and a typist takes one test file. Give each file its own typist.`;
  } else if (tooMany && !SPLIT.test(text)) {
    return `SIZE says tests=${tests}, and a ${type} takes fewer than ${at} new tests. Split the job, or add a line \`SPLIT: no, REASON\`.`;
  }
  return null;
}

/** Keep every accepted SPLIT, so the exceptions can be looked at later. */
function logSplit(type: Worker, text: string, description: unknown, dir: string): void {
  const reason = type !== "typist" && SPLIT.exec(text)?.[1].trim();
  if (!reason) return;
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "split-log.jsonl"), JSON.stringify({ time: new Date().toISOString(), description: String(description ?? ""), reason }) + "\n");
}

const lacksReadCheck = (text: string) => !(text.includes("READ:") && text.includes("CHECK:"));
const NEEDS_READ_CHECK = "A typist brief needs `READ:` and `CHECK:`. Add what to read and the command that proves the result, then send it again.";

function checkSpawn(toolInput: Record<string, unknown>, dir: string): string | null {
  const type = toolInput.subagent_type || "general-purpose";
  const prompt = toolInput.prompt;
  if (!isWorker(type) || typeof prompt !== "string") return null;
  const problem = sizeProblem(type, prompt);
  if (problem) return problem;
  if (type === "typist" && lacksReadCheck(prompt)) return NEEDS_READ_CHECK;
  logSplit(type, prompt, toolInput.description, dir);
  return null;
}

/** Where Claude Code keeps the logs and meta files of this session's subagents. */
function subagentsDir(input: HookInput): string | null {
  const t = input.transcript_path;
  if (!t) return null;
  return basename(dirname(t)) === "subagents" ? dirname(t) : join(t.replace(/\.jsonl$/, ""), "subagents");
}

/** The type of an earlier worker, from `agent-ID.meta.json`; an unknown target throws or gives undefined. */
function targetType(input: HookInput, to: unknown): unknown {
  const logs = subagentsDir(input);
  if (!logs || typeof to !== "string" || !/^[\w-]+$/.test(to)) return undefined;
  const meta = join(logs, `agent-${to}.meta.json`);
  return existsSync(meta) ? JSON.parse(readFileSync(meta, "utf8")).agentType : undefined;
}

function checkMessage(input: HookInput, dir: string): string | null {
  const t = input.tool_input ?? {};
  const message = t.message ?? t.content;
  if (typeof message !== "string") return null;
  const type = targetType(input, t.to ?? t.recipient);
  if (!isWorker(type)) return null;
  if (!SIZE.test(message))
    return message.length > LIMITS.messageChars
      ? `This message to a ${type} is over ${LIMITS.messageChars} characters and has no size line. Add \`SIZE: tests=N files=M\`, or shorten it.`
      : null;
  const problem = sizeProblem(type, message);
  if (problem) return problem;
  if (type === "typist" && message.length > LIMITS.messageChars && lacksReadCheck(message)) return NEEDS_READ_CHECK;
  logSplit(type, message, t.summary, dir);
  // the accepted message is a new job: its count starts over, and it says whether a SPLIT holds
  const file = workerFile(dir, input.session_id, t.to ?? t.recipient);
  mkdirSync(dirname(file), { recursive: true });
  rmSync(file, { force: true });
  writeFileSync(`${file}.split`, SPLIT.test(message) ? "yes" : "no");
  return null;
}

/** A worker's count of new tests; `.split` beside it holds what its latest accepted message said. */
const workerFile = (dir: string, session: unknown, agent: unknown) => join(dir, "tests", `${session}.${agent}`);

// ---- new tests written inside a worker ----------------------------------------------------------

/** Rust `#[..test]` attributes, JS `test`/`it` (also `.each`), Python, Go, Java and Swift test forms. */
const TEST_MARKER = /^[ \t]*(?:#\[(?:\w+::)*\w*test[\](]|(?:test|it)(?:\.each)?\(|(?:async )?def test_|func Test|@Test\b)/gm;
const countTests = (text: unknown) => (typeof text === "string" ? (text.match(TEST_MARKER)?.length ?? 0) : 0);

/** Markers in the present file, 0 when there is none. */
const testsInFile = (file: string) => (existsSync(file) ? countTests(readFileSync(file, "utf8")) : 0);

interface Target {
  file: string;
  append: boolean;
}

/**
 * What a heredoc feeds: a `file` that `cat > F <<X` or `tee F <<X` writes; a `patch` (`patch`, `git apply`);
 * `code` run by an interpreter; or `other` (`git commit -F -`, `gh`, a bare `cat <<X`, ...).
 */
type HeredocFeed = { kind: "file"; to: Target } | { kind: "patch" | "code" | "other" };

const RUNNERS = new Set(["python", "python3", "node", "bun", "deno", "perl", "ruby", "sh", "bash"]);

/** Per heredoc, in order: what it feeds, see `HeredocFeed`. */
function heredocTargets(text: string, cwd: string): HeredocFeed[] {
  const segments: { words: string[]; to?: Target; heredocs: number; piped: boolean }[] = [{ words: [], heredocs: 0, piped: false }];
  const toks = tokenize(text);
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    const seg = segments[segments.length - 1];
    const next = toks[i + 1]?.t === "word" ? toks[i + 1].v : undefined;
    if (tk.t === "word") seg.words.push(tk.v);
    else if ([";", "&&", "||", "|", "|&", "&", "(", ")"].includes(tk.v)) segments.push({ words: [], heredocs: 0, piped: tk.v.startsWith("|") && tk.v !== "||" });
    else {
      if (tk.v === "<<") seg.heredocs++;
      else if ((tk.v === ">" || tk.v === ">>" || tk.v === ">|") && next && !SAFE_TARGETS.test(next)) seg.to = { file: next, append: tk.v === ">>" };
      if (next !== undefined) i++; // the word belongs to the redirect
    }
  }
  const targets: HeredocFeed[] = [];
  let dir = cwd;
  segments.forEach((seg, i) => {
    const words = skipWrappers(seg.words);
    if (words[0] === "cd" && words[1]) dir = resolve(dir, words[1]);
    if (!seg.heredocs) return;
    const piped = segments[i + 1]?.piped ? segments[i + 1] : undefined;
    const writer = words[0] === "cat" && !seg.to && piped ? piped : seg;
    const [cmd, ...args] = skipWrappers(writer.words);
    let to = cmd === "cat" || cmd === "tee" ? writer.to : undefined;
    const file = cmd === "tee" ? operands(args).find((a) => !SAFE_TARGETS.test(a)) : undefined;
    if (file) to = { file, append: args.some((a) => a === "-a" || a === "--append") };
    let kind: HeredocFeed;
    if (to) kind = { kind: "file", to: { file: resolve(dir, to.file), append: to.append } };
    else if (cmd === "patch" || (cmd === "git" && args[0] === "apply")) kind = { kind: "patch" };
    else if (RUNNERS.has(cmd)) kind = { kind: "code" };
    else kind = { kind: "other" };
    for (let n = 0; n < seg.heredocs; n++) targets.push(kind);
  });
  return targets;
}

/** New test markers in the heredocs of a shell command. Only heredocs that hold code count (see `HeredocFeed`); commands without a heredoc count nothing. */
function shellTests(command: string, cwd: string): number {
  const { text, heredocs } = splitHeredocs(command);
  if (!heredocs.length) return 0;
  const targets = heredocTargets(text, cwd);
  let total = 0;
  let k = 0;
  heredocs.forEach(({ header, body }) => {
    // A heredoc inside a quoted substitution (`"$(cat <<'EOF'`) is a message, not code: the tokenizer does not see it and it takes no target.
    if (/"\$\([^"]*<</.test(header)) return;
    const to = targets[k++] ?? { kind: "code" as const }; // no target found: count as before
    let added: number;
    if (to.kind === "file") {
      const f = to.to.file;
      const inCwd = f === cwd || f.startsWith(cwd.replace(/\/+$/, "") + "/");
      added = isTempTarget(f) && !inCwd ? 0 : countTests(body) - (to.to.append ? 0 : testsInFile(f));
    }
    else if (to.kind === "patch") {
      const side = (sign: string) => countTests(body.split("\n").filter((l) => l.startsWith(sign)).map((l) => l.slice(1)).join("\n"));
      added = side("+") - side("-");
    } else added = to.kind === "code" ? countTests(body) : 0;
    total += Math.max(0, added);
  });
  return total;
}

/** New test markers this call would add; moved or rewritten tests cancel out within one call. */
function newTests(tool: string, t: Record<string, unknown>, cwd: string): number {
  if (tool === "Bash") return shellTests(String(t.command ?? ""), cwd);
  let before = 0;
  let after = 0;
  if (tool === "Write") {
    before = testsInFile(String(t.file_path));
    after = countTests(t.content);
  } else if (tool === "Edit" || tool === "MultiEdit") {
    for (const e of (tool === "Edit" ? [t] : t.edits) as Record<string, unknown>[]) {
      before += countTests(e.old_string);
      after += countTests(e.new_string);
    }
  }
  return Math.max(0, after - before);
}

/** The worker's brief: the first user line of its own log, or null when it cannot be found. */
function workerBrief(input: HookInput): string | null {
  const logs = subagentsDir(input);
  if (!logs) return null;
  const fd = openSync(join(logs, `agent-${input.agent_id}.jsonl`), "r");
  const buf = Buffer.alloc(LIMITS.logHeadBytes);
  let head: string;
  try {
    head = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
  } finally {
    closeSync(fd);
  }
  for (const line of head.split("\n")) {
    const entry = JSON.parse(line);
    if (entry.type !== "user" || entry.isMeta) continue;
    const content = entry.message.content;
    return typeof content === "string" ? content : content.map((c: { text?: string }) => c.text ?? "").join("\n");
  }
  return null;
}

/** Whether the latest accepted brief or message gave a SPLIT; null when that cannot be read. */
function workerSplit(input: HookInput, file: string, dir: string): boolean | null {
  if (existsSync(`${file}.split`)) return readFileSync(`${file}.split`, "utf8") === "yes";
  let problem = "no brief found";
  try {
    const brief = workerBrief(input);
    if (brief !== null) return SPLIT.test(brief);
  } catch (e) {
    problem = String(e);
  }
  // the call is allowed, but a limit that never fires has to be noticed
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "guard-log.jsonl"), JSON.stringify({ time: new Date().toISOString(), agent_id: input.agent_id, problem }) + "\n");
  return null;
}

/** Add up a worker's new tests per agent_id and refuse the call that reaches its limit. */
function checkWorkerTests(input: HookInput, dir: string): string | null {
  const type = input.agent_type;
  if ((type !== "coder" && type !== "typist") || !/^[\w.-]+$/.test(`${input.agent_id}`)) return null;
  const added = newTests(input.tool_name ?? "", input.tool_input ?? {}, input.cwd || process.cwd());
  if (!added) return null;
  const file = workerFile(dir, input.session_id, input.agent_id);
  const total = added + (existsSync(file) ? readFileSync(file, "utf8").split("\n").reduce((sum, n) => sum + Number(n), 0) : 0);
  const at = LIMITS.refuseTestsAt[type];
  if (total >= at) {
    const split = workerSplit(input, file, dir);
    if (split !== null && !(type === "coder" && split))
      return `This call would bring your new tests to ${total}, and a ${type} stops before ${at}. Commit what you have, then return the rest as a list.`;
  }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${added}\n`);
  return null;
}

// ---- shell write detection ---------------------------------------------------------------------

const SAFE_TARGETS = /^(\/dev\/(null|stdout|stderr|tty|fd\/\d+))$/;
const WRAPPERS = new Set(["sudo", "env", "command", "builtin", "exec", "time", "nohup", "nice", "xargs", "then", "do", "else", "!"]);
const WRITE_CMDS = new Set(["rm", "rmdir", "mv", "cp", "touch", "mkdir", "ln", "install", "chmod", "chown", "chgrp", "truncate", "patch", "unlink", "shred"]);
const INTERPRETERS = new Set(["python", "python3", "node", "bun", "deno", "ruby", "perl", "php"]);
const SHELLS = new Set(["sh", "bash", "zsh"]);
const WRITE_CODE =
  /open\s*\([^)]*,\s*(mode\s*=\s*)?['"][rbt]*[wax+][rwxabt+]*['"]|write_text|write_bytes|writeFile|appendFile|createWriteStream|Bun\.write|\.write\s*\(|os\.(remove|rename|unlink|makedirs|mkdir|rmdir|replace)|shutil\.|unlink|rmSync|rmdirSync|mkdirSync|renameSync|copyFile|File\.(write|open)|IO\.write|fs\.\w*(write|append|unlink|rm|mkdir|rename|copy)/i;

interface Heredoc {
  header: string;
  body: string;
}

/** Remove heredoc bodies (they are data for the command, not shell syntax) but keep them for inspection. */
export function splitHeredocs(cmd: string): { text: string; heredocs: Heredoc[] } {
  const lines = cmd.split("\n");
  const kept: string[] = [];
  const heredocs: Heredoc[] = [];
  let pending: { delim: string; header: string; body: string[] }[] = [];
  for (const line of lines) {
    if (pending.length) {
      const cur = pending[0];
      if (line.trim() === cur.delim) {
        heredocs.push({ header: cur.header, body: cur.body.join("\n") });
        pending.shift();
      } else cur.body.push(line);
      continue;
    }
    kept.push(line);
    for (const m of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][\w]*)\1/g)) {
      pending.push({ delim: m[2], header: line, body: [] });
    }
  }
  for (const p of pending) heredocs.push({ header: p.header, body: p.body.join("\n") }); // unterminated
  return { text: kept.join("\n"), heredocs };
}

type Tok = { t: "word"; v: string; raw: boolean } | { t: "op"; v: string };

/** Minimal shell tokenizer: words (quotes removed) and control/redirect operators. */
export function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let cur = "";
  let has = false;
  const flush = () => {
    if (has) out.push({ t: "word", v: cur, raw: false });
    cur = "";
    has = false;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      cur += src[++i] ?? "";
      has = true;
    } else if (c === "'") {
      const j = src.indexOf("'", i + 1);
      cur += src.slice(i + 1, j < 0 ? undefined : j);
      has = true;
      i = j < 0 ? src.length : j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === "\\") j++;
        else cur += src[j];
      }
      has = true;
      i = j;
    } else if (c === " " || c === "\t") flush();
    else if (c === "\n" || c === ";") {
      flush();
      out.push({ t: "op", v: ";" });
    } else if (c === "#" && !has) {
      while (i < src.length && src[i] !== "\n") i++;
      i--;
    } else if (c === "&" || c === "|") {
      const two = src.slice(i, i + 2);
      if (c === "&" && src[i + 1] === ">") {
        flush();
        const op = src.slice(i, i + 3) === "&>>" ? "&>>" : "&>";
        out.push({ t: "op", v: op });
        i += op.length - 1;
      } else {
        flush();
        const op = two === "&&" || two === "||" || two === "|&" ? two : c;
        out.push({ t: "op", v: op });
        i += op.length - 1;
      }
    } else if (c === ">" || c === "<") {
      // a bare number right before the operator is an fd prefix (2>&1), not an argument
      if (has && /^\d+$/.test(cur)) {
        cur = "";
        has = false;
      } else flush();
      const three = src.slice(i, i + 3);
      const two = src.slice(i, i + 2);
      const op = three === "<<<" ? "<<<" : ["<<", ">>", ">&", ">|", "<&", "<>"].includes(two) ? two : c;
      out.push({ t: "op", v: op });
      i += op.length - 1;
    } else if (c === "(" || c === ")") {
      flush();
      out.push({ t: "op", v: c });
    } else {
      cur += c;
      has = true;
    }
  }
  flush();
  return out;
}

function skipWrappers(words: string[]): string[] {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || WRAPPERS.has(words[i]))) i++;
  return words.slice(i);
}

function gitSubcommand(args: string[]): { sub?: string; rest: string[]; dir?: string } {
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-C") dir = args[++i];
    else if (a === "-c" || a === "--git-dir" || a === "--work-tree") i++;
    else if (!a.startsWith("-")) return { sub: a, rest: args.slice(i + 1), dir };
  }
  return { rest: [], dir };
}

// ---- temp locations: writes there are not project files ---------------------------------------

/** Writes to these roots are allowed: /tmp, /private/tmp (incl. Claude scratchpads), $TMPDIR, the session scratchpad. */
export function tempRoots(extra: string[] = []): string[] {
  const roots = ["/tmp", "/private/tmp", process.env.TMPDIR, tmpdir(), ...extra]
    .filter((r): r is string => !!r)
    .map((r) => posix.normalize(r).replace(/\/+$/, ""))
    .filter((r) => r.startsWith("/") && r.length > 1);
  return [...new Set(roots)];
}

/** True when `p` is an absolute path strictly under a temp root (after expanding a leading $TMPDIR). */
export function isTempTarget(p: string, extra: string[] = []): boolean {
  let q = p;
  const tmp = process.env.TMPDIR || tmpdir();
  q = q.replace(/^\$\{TMPDIR\}|^\$TMPDIR/, tmp.replace(/\/+$/, ""));
  if (!q.startsWith("/") || /[$`~\n]/.test(q)) return false;
  const n = posix.normalize(q);
  return tempRoots(extra).some((r) => n.startsWith(r + "/"));
}

/** Non-flag arguments of a command (after `--` everything counts). */
function operands(args: string[]): string[] {
  const out: string[] = [];
  let rest = false;
  for (const a of args) {
    if (!rest && a === "--") rest = true;
    else if (rest || !a.startsWith("-")) out.push(a);
  }
  return out;
}

/** True when the command writes outside the temp roots (or in a way we cannot attribute to a target). */
function commandWrites(words: string[], extra: string[]): boolean {
  const w = skipWrappers(words);
  if (!w.length) return false;
  const cmd = basename(w[0]);
  const args = w.slice(1);
  const temp = (p: string) => isTempTarget(p, extra);
  const allTemp = (ps: string[]) => ps.length > 0 && ps.every(temp);

  if (cmd === "cp" || cmd === "install" || cmd === "ln") {
    const t = args.findIndex((a) => a === "-t" || a === "--target-directory");
    if (t >= 0) return !temp(args[t + 1] ?? "");
    const ops = operands(args);
    return !(ops.length >= 2 && temp(ops[ops.length - 1])); // only the destination is written
  }
  if (cmd === "mv" || cmd === "rm" || cmd === "rmdir" || cmd === "touch" || cmd === "mkdir" || cmd === "unlink" || cmd === "shred" || cmd === "patch") {
    return !allTemp(operands(args)); // sources of mv and every operand of the others are modified
  }
  if (cmd === "chmod" || cmd === "chown" || cmd === "chgrp") return !allTemp(operands(args).slice(1)); // first operand is mode/owner
  if (cmd === "truncate") {
    const s = args.findIndex((a) => a === "-s" || a === "--size");
    return !allTemp(operands(s >= 0 ? args.filter((_, i) => i !== s + 1) : args));
  }
  if (cmd === "tee") return operands(args).some((a) => !SAFE_TARGETS.test(a) && !temp(a));
  if (cmd === "dd") return args.some((a) => a.startsWith("of=") && !SAFE_TARGETS.test(a.slice(3)) && !temp(a.slice(3)));
  if (cmd === "sed" || cmd === "perl" || cmd === "ruby") {
    if (args.some((a) => a === "--in-place" || a.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(a))) {
      // BSD sed takes the backup suffix as a separate argument: `-i ''`
      const ops = operands(args.filter((a, i) => !(i > 0 && (/^(-e|-f|--expression|--file)$/.test(args[i - 1]) || (a === "" && args[i - 1] === "-i")))));
      const scriptGiven = args.some((a) => /^(-e|-f|--expression|--file)$/.test(a));
      return !allTemp(scriptGiven ? ops : ops.slice(1)); // without -e/-f the first operand is the script
    }
  }
  if (cmd === "curl") {
    if (args.some((a) => /^(-O|--remote-name|--output-dir)/.test(a))) return true;
    const o = args.findIndex((a) => a === "-o" || a === "--output");
    if (o >= 0) return !temp(args[o + 1] ?? "");
  }
  if (cmd === "wget") {
    const o = args.indexOf("-O");
    if (o >= 0 && (args[o + 1] === "-" || temp(args[o + 1] ?? ""))) return false;
    return true;
  }
  if (cmd === "find") {
    const roots: string[] = [];
    for (const a of args) {
      if (a.startsWith("-") || a === "(" || a === "!") break;
      roots.push(a);
    }
    if (allTemp(roots)) return false; // everything find does stays under the temp roots
    if (args.some((a) => a === "-delete" || a === "-fprint" || a === "-fprintf")) return true;
    const i = args.findIndex((a) => a === "-exec" || a === "-execdir");
    if (i >= 0 && commandWrites(args.slice(i + 1), extra)) return true;
  }
  if (cmd === "git") {
    const { sub, rest, dir } = gitSubcommand(args);
    if (dir && temp(dir)) return false;
    if (sub && ["apply", "am", "restore", "clean", "rm", "mv"].includes(sub)) return true;
    if (sub === "checkout" && rest.includes("--")) return true;
  }
  if (SHELLS.has(cmd)) {
    const i = args.indexOf("-c");
    if (i >= 0 && args[i + 1] && bashWritesFiles(args[i + 1], extra)) return true;
  }
  if (INTERPRETERS.has(cmd)) {
    const i = args.findIndex((a) => /^(-c|-e|-E|-p|--eval|--print)$/.test(a));
    if (i >= 0 && WRITE_CODE.test(args.slice(i + 1).join(" "))) return true; // inline code: targets unknowable
  }
  if (WRITE_CMDS.has(cmd)) return true;
  return false;
}

/**
 * True when the shell command would write/delete files outside the temp roots (redirects, rm/mv/cp/tee/
 * sed -i/git apply, inline scripts). `extra` adds allowed roots (the session scratchpad).
 */
export function bashWritesFiles(command: string, extra: string[] = []): boolean {
  const { text, heredocs } = splitHeredocs(command);
  // heredocs fed to an interpreter or shell are scripts: inspect them; every other heredoc is plain data
  for (const h of heredocs) {
    const head = skipWrappers(tokenize(h.header).filter((t): t is Tok & { t: "word" } => t.t === "word").map((t) => t.v));
    const cmd = head.length ? basename(head[0]) : "";
    if (SHELLS.has(cmd) && bashWritesFiles(h.body, extra)) return true;
    if (INTERPRETERS.has(cmd) && WRITE_CODE.test(h.body)) return true;
  }
  const toks = tokenize(text);
  let words: string[] = [];
  const endSegment = () => {
    if (words.length && commandWrites(words, extra)) return true;
    words = [];
    return false;
  };
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (tk.t === "word") {
      words.push(tk.v);
      continue;
    }
    if (tk.v === ">" || tk.v === ">>" || tk.v === ">|" || tk.v === "&>" || tk.v === "&>>" || tk.v === ">&") {
      const next = toks[i + 1];
      const target = next?.t === "word" ? next.v : undefined;
      if (tk.v === ">&" && (target === undefined || /^(\d+|-)$/.test(target))) {
        i++; // fd duplication: 2>&1, >&2
        continue;
      }
      if (target === undefined) continue; // process substitution >(...)
      if (!SAFE_TARGETS.test(target) && !isTempTarget(target, extra)) return true;
      i++;
      continue;
    }
    if (tk.v === "<" || tk.v === "<<" || tk.v === "<<<" || tk.v === "<&" || tk.v === "<>") {
      if (toks[i + 1]?.t === "word") i++; // redirect source / here-string word is not a command word
      continue;
    }
    if (endSegment()) return true; // ; && || | & ( )
  }
  return endSegment();
}

// ---- hook entry --------------------------------------------------------------------------------

export function isOrchestrateSkill(toolInput: Record<string, unknown> | undefined): boolean {
  const s = String(toolInput?.skill ?? "").replace(/^\//, "");
  return s === "orchestrate" || s.endsWith(":orchestrate");
}

/** Handle one hook event. Returns the deny reason for a PreToolUse denial, else null. */
export function handle(input: HookInput, dir: string = stateDir()): string | null {
  switch (input.hook_event_name) {
    case "PostToolUse":
      if (input.tool_name === "Skill" && !input.agent_id && isOrchestrateSkill(input.tool_input)) setOn(input.session_id, true, dir);
      return null;
    case "UserPromptSubmit":
      if (/^\s*\/orchestrate-off(\s|$)/.test(input.prompt ?? "")) setOn(input.session_id, false, dir);
      else if (!input.agent_id && /^\s*\/orchestrate(\s|$)/.test(input.prompt ?? "")) setOn(input.session_id, true, dir); // typed by the user
      return null;
    case "PreToolUse": {
      if (!isOn(input.session_id, dir)) return null;
      if (input.agent_id) return checkWorkerTests(input, dir); // nothing else limits subagents
      if (EDIT_TOOLS.has(input.tool_name ?? "")) return DENY_EDIT;
      if (input.tool_name === "Agent") return checkSpawn(input.tool_input ?? {}, dir);
      if (input.tool_name === "SendMessage") return checkMessage(input, dir);
      if (input.tool_name === "Bash" && bashWritesFiles(String(input.tool_input?.command ?? ""), input.scratchpad_dir ? [input.scratchpad_dir] : [])) return DENY_SHELL;
      return null;
    }
    default:
      return null;
  }
}

export function denyOutput(reason: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
}

if (import.meta.main) {
  try {
    const input = JSON.parse(await Bun.stdin.text()) as HookInput;
    const reason = handle(input);
    if (reason) console.log(denyOutput(reason));
  } catch {
    // never break the session because of a guard bug: no output = no decision
  }
  process.exit(0);
}
