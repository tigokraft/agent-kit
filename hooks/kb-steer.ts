#!/usr/bin/env bun
// KB steering hook (Claude Code). Soft, never blocks:
//   PreToolUse Read|Grep|Bash   the target is a source file in the code index that was not shown yet -> inject its outline
//                               (budgeted) + KB note as additionalContext, so the agent reads only the line ranges it needs.
//   SessionStart (compact)      clear what was shown, because the context that held it is gone.
// Cap: 5 injections per session and agent (subagents have their own context). Fails open within 2 s: no output, no decision.
// State: $KB_HOME/state/steer/<session_id>.json  {"<agent key>": ["path", ...]}
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { renderOutline } from "../kb/src/format.ts";
import { openKb, resolveRepoRoot } from "../kb/src/store.ts";

export interface SteerInput {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
}

export const MAX_PER_AGENT = 5;
export const MIN_FILE_BYTES = 3000; // below this an outline saves nothing
export const OUTLINE_BUDGET = 1200;
export const TIMEOUT_MS = 2000;

export function stateDir(): string {
  return join(process.env.KB_HOME || join(homedir(), ".kb"), "state", "steer");
}

function stateFile(sessionId: string | undefined, dir: string): string | null {
  return sessionId && /^[\w.-]+$/.test(sessionId) ? join(dir, `${sessionId}.json`) : null;
}

type State = Record<string, string[]>;

function readState(file: string): State {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as State) : {};
  } catch {
    return {};
  }
}

/** Split a command line into words, honouring simple single/double quotes. */
export function words(cmd: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(cmd); m; m = re.exec(cmd)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const READERS = new Set(["cat", "head", "tail", "less", "more", "bat", "grep", "rg", "egrep", "fgrep", "ag", "sed", "awk", "nl"]);

/** Candidate file operands of a simple read-like shell command (no pipes, redirects or substitutions). */
export function bashTargets(command: string, cwd: string): string[] {
  if (/[|;&<>`$()]/.test(command)) return [];
  const w = words(command.trim());
  if (!w.length || !READERS.has(w[0])) return [];
  if (w[0] === "sed" && !w.includes("-n")) return [];
  const files: string[] = [];
  for (const a of w.slice(1)) {
    if (a.startsWith("-")) continue;
    const abs = isAbsolute(a) ? a : resolve(cwd, a);
    try {
      if (statSync(abs).isFile()) files.push(abs);
    } catch {
      // pattern or option value, not a file
    }
  }
  return files;
}

/** Files the tool call is about to read (absolute paths); a ranged Read is already targeted and yields none. */
export function targets(input: SteerInput): string[] {
  const ti = input.tool_input ?? {};
  const cwd = input.cwd || process.cwd();
  const abs = (p: unknown) => (typeof p === "string" && p ? (isAbsolute(p) ? p : resolve(cwd, p)) : null);
  if (input.tool_name === "Read") {
    if (ti.offset !== undefined || ti.limit !== undefined) return [];
    const p = abs(ti.file_path);
    return p ? [p] : [];
  }
  if (input.tool_name === "Grep") {
    const p = abs(ti.path);
    return p ? [p] : [];
  }
  if (input.tool_name === "Bash") return bashTargets(String(ti.command ?? ""), cwd);
  return [];
}

/**
 * Handle one hook event. Returns the context to inject, or null (nothing to say, or anything unexpected).
 * SessionStart clears the state of that session.
 */
export async function handle(input: SteerInput, dir: string = stateDir()): Promise<string | null> {
  const file = stateFile(input.session_id, dir);
  if (!file) return null;
  if (input.hook_event_name === "SessionStart") {
    rmSync(file, { force: true });
    return null;
  }
  if (input.hook_event_name !== "PreToolUse") return null;

  const key = input.agent_id || "main";
  const state = readState(file);
  const shown = state[key] ?? [];
  if (shown.length >= MAX_PER_AGENT) return null;

  for (const target of targets(input)) {
    let abs: string;
    let size: number;
    try {
      abs = realpathSync(target); // the repo root comes from git, which resolves symlinks (/var -> /private/var on macOS)
      const st = statSync(abs);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    if (size < MIN_FILE_BYTES || shown.includes(abs)) continue;
    const root = resolveRepoRoot(dirname(abs));
    // Never build an index from a hook: only use one that already exists.
    if (!root || !existsSync(join(root, ".kb", "index.db"))) continue;
    const rel = relative(root, abs);
    if (rel.startsWith("..")) continue;

    const kb = openKb(root);
    let outline: string;
    try {
      if (!kb.repo) continue;
      outline = await renderOutline(kb.repo, rel, OUTLINE_BUDGET);
    } finally {
      kb.repo?.close();
      kb.global.close();
    }
    if (/^(Not in code index|path outside repo|Not inside a repo)/.test(outline)) continue;

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...state, [key]: [...shown, abs] }));
    return [
      `kb-steer: ${rel} is in the code index. Its outline is below; read only the line ranges you need (offset/limit), or use kb_def / kb_callers instead of reading or grepping the whole file.`,
      outline,
    ].join("\n");
  }
  return null;
}

export function contextOutput(text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } });
}

if (import.meta.main) {
  try {
    const input = JSON.parse(await Bun.stdin.text()) as SteerInput;
    const text = await Promise.race([handle(input), new Promise<null>((r) => setTimeout(() => r(null), TIMEOUT_MS))]);
    if (text) console.log(contextOutput(text));
  } catch {
    // fail open: a steering bug must never break the session
  }
  process.exit(0);
}
