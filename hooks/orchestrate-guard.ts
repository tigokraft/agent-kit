#!/usr/bin/env bun
// Orchestrator-mode guard (Claude Code hook). One script, four registrations:
//   PostToolUse(Skill)   the `orchestrate` skill was loaded      -> mode ON for this session
//   UserPromptSubmit     the user typed `/orchestrate-off`        -> mode OFF for this session
//   PreToolUse           Edit|Write|MultiEdit|NotebookEdit|Bash   -> deny file writes in the MAIN session
// Subagents are never affected: hook input carries agent_id only when the call happens inside a subagent.
// State: ~/.kb/state/orchestrate/<session_id> holds an ISO timestamp while the mode is on.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  prompt?: string;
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
  "Orchestrator mode is on: the main session does not edit files. Delegate the change to agy (agy-run) or a `coder` subagent. Only the user can turn this off with /orchestrate-off.";
export const DENY_SHELL =
  "Orchestrator mode is on: shell writes to project files are not allowed in the main session. Delegate the change to agy (agy-run) or a `coder` subagent. Only the user can turn this off with /orchestrate-off.";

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

function gitSubcommand(args: string[]): { sub?: string; rest: string[] } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree") i++;
    else if (!a.startsWith("-")) return { sub: a, rest: args.slice(i + 1) };
  }
  return { rest: [] };
}

function commandWrites(words: string[], heredocs: Heredoc[]): boolean {
  const w = skipWrappers(words);
  if (!w.length) return false;
  const cmd = basename(w[0]);
  const args = w.slice(1);
  if (WRITE_CMDS.has(cmd)) return true;
  if (cmd === "tee") return args.some((a) => !a.startsWith("-") && !SAFE_TARGETS.test(a));
  if (cmd === "dd") return args.some((a) => a.startsWith("of=") && !SAFE_TARGETS.test(a.slice(3)));
  if (cmd === "sed" || cmd === "perl" || cmd === "ruby") {
    if (args.some((a) => a === "--in-place" || a.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(a))) return true;
  }
  if (cmd === "curl" && args.some((a) => /^(-o|-O|--output|--output-dir|--remote-name)/.test(a))) return true;
  if (cmd === "wget") return !(args.includes("-O") && args[args.indexOf("-O") + 1] === "-");
  if (cmd === "find" && args.some((a) => a === "-delete" || a === "-fprint" || a === "-fprintf")) return true;
  if (cmd === "find") {
    const i = args.findIndex((a) => a === "-exec" || a === "-execdir");
    if (i >= 0 && commandWrites(args.slice(i + 1), [])) return true;
  }
  if (cmd === "git") {
    const { sub, rest } = gitSubcommand(args);
    if (sub && ["apply", "am", "restore", "clean", "rm", "mv"].includes(sub)) return true;
    if (sub === "checkout" && rest.includes("--")) return true;
  }
  if (SHELLS.has(cmd)) {
    const i = args.indexOf("-c");
    if (i >= 0 && args[i + 1] && bashWritesFiles(args[i + 1])) return true;
  }
  if (INTERPRETERS.has(cmd)) {
    const i = args.findIndex((a) => /^(-c|-e|-E|-p|--eval|--print)$/.test(a));
    if (i >= 0 && WRITE_CODE.test(args.slice(i + 1).join(" "))) return true;
  }
  return false;
}

/** True when the shell command would write/delete files (redirects, rm/mv/cp/tee/sed -i/git apply, inline scripts). */
export function bashWritesFiles(command: string): boolean {
  const { text, heredocs } = splitHeredocs(command);
  // heredocs fed to an interpreter or shell are scripts: inspect them; every other heredoc is plain data
  for (const h of heredocs) {
    const head = skipWrappers(tokenize(h.header).filter((t): t is Tok & { t: "word" } => t.t === "word").map((t) => t.v));
    const cmd = head.length ? basename(head[0]) : "";
    if (SHELLS.has(cmd) && bashWritesFiles(h.body)) return true;
    if (INTERPRETERS.has(cmd) && WRITE_CODE.test(h.body)) return true;
  }
  const toks = tokenize(text);
  let words: string[] = [];
  const endSegment = () => {
    if (words.length && commandWrites(words, heredocs)) return true;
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
      if (!SAFE_TARGETS.test(target)) return true;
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
      return null;
    case "PreToolUse": {
      if (input.agent_id) return null; // subagents are unaffected
      if (!isOn(input.session_id, dir)) return null;
      if (EDIT_TOOLS.has(input.tool_name ?? "")) return DENY_EDIT;
      if (input.tool_name === "Bash" && bashWritesFiles(String(input.tool_input?.command ?? ""))) return DENY_SHELL;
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
