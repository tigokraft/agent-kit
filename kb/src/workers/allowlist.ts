/** Read-only git inspection commands always permitted in allowlists. */
export const GIT_READONLY: string[] = [
  "git status",
  "git diff",
  "git log",
  "git show",
];

const DENY_LIST: readonly string[] = [
  "git push",
  "git remote",
  "git config",
  "git reset",
  "git clean",
  "git checkout",
  "git branch",
  "git worktree",
  "git diff --output",
  "git log --output",
  "git show --output",
  "curl",
  "wget",
  "nc",
  "ssh",
  "scp",
  "rsync",
  "ftp",
  "gh",
  "sudo",
  "chmod",
  "dd",
  "npm install",
  "npm i",
  "npm ci",
  "pnpm add",
  "pnpm install",
  "yarn add",
  "yarn install",
  "bun add",
  "bun install",
  "bun i",
  "bun x",
  "bunx",
  "npx",
  "pip install",
  "pip3 install",
  "rm",
];

/** Command prefixes every shell-capable adapter must deny. */
export function denyPrefixes(): string[] {
  return [...DENY_LIST];
}

/** Compatibility alias equal to denyPrefixes(). */
export const NEVER: string[] = denyPrefixes();

export interface RejectedPrefix {
  prefix: string;
  reason: string;
}

export interface SanitizeAllowResult {
  allowed: string[];
  rejected: RejectedPrefix[];
}

const SHELL_META_RE = /[$`><&|;(){}\\]/;
const NEWLINE_RE = /[\r\n]/;
const QUOTES_RE = /['"]/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SCRIPT_NAME_RE = /^[A-Za-z0-9:_-]+$/;
const ARG_TOKEN_RE = /^[A-Za-z0-9./=:@_-]+$/;

const DISALLOWED_LAUNCHERS = new Set(["sh", "bash", "zsh", "env", "node"]);

const DENY_TOKEN_LIST: string[][] = DENY_LIST.map((p) => p.trim().split(/\s+/));

function tokensStartWith(tokens: readonly string[], prefix: readonly string[]): boolean {
  if (tokens.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (tokens[i] !== prefix[i]) return false;
  }
  return true;
}

function matchingDenyPrefix(tokens: readonly string[]): string | null {
  for (let i = 0; i < DENY_TOKEN_LIST.length; i++) {
    if (tokensStartWith(tokens, DENY_TOKEN_LIST[i])) {
      return DENY_LIST[i];
    }
  }
  if (
    tokens[0] === "git" &&
    tokens.some((tok) => tok === "--output" || tok.startsWith("--output="))
  ) {
    return "git --output";
  }
  return null;
}

function matchAllowedRunnerTokens(tokens: readonly string[]): { runnerLen: number } | { reason: string } {
  const [t0, t1, t2] = tokens;

  if (DISALLOWED_LAUNCHERS.has(t0)) {
    return { reason: `disallowed shell/interpreter "${t0}"` };
  }

  if (t0 === "python") {
    if (t1 === "-m" && t2 === "pytest") {
      return { runnerLen: 3 };
    }
    return { reason: 'python is only allowed as "python -m pytest"' };
  }

  if ((t0 === "bun" || t0 === "npm" || t0 === "pnpm") && t1 === "run") {
    if (!t2) return { reason: `${t0} run requires a script name` };
    if (t2.startsWith("-") || !SCRIPT_NAME_RE.test(t2)) {
      return { reason: `invalid script name "${t2}" for ${t0} run` };
    }
    return { runnerLen: 3 };
  }

  if (t0 === "bun" && t1 === "test") return { runnerLen: 2 };
  if (t0 === "npm" && t1 === "test") return { runnerLen: 2 };
  if (t0 === "pnpm" && t1 === "test") return { runnerLen: 2 };
  if (t0 === "yarn" && t1 === "test") return { runnerLen: 2 };
  if (t0 === "cargo" && (t1 === "test" || t1 === "check" || t1 === "clippy")) return { runnerLen: 2 };
  if (t0 === "go" && (t1 === "test" || t1 === "vet")) return { runnerLen: 2 };
  if (t0 === "pytest") return { runnerLen: 1 };
  if (t0 === "tsc") return { runnerLen: 1 };
  if (t0 === "git" && (t1 === "status" || t1 === "diff" || t1 === "log" || t1 === "show")) {
    return { runnerLen: 2 };
  }

  return { reason: `unknown or disallowed command runner "${t0}${t1 ? ` ${t1}` : ""}"` };
}

function validatePrefix(raw: string): { ok: true; normalized: string } | { ok: false; reason: string } {
  if (NEWLINE_RE.test(raw)) return { ok: false, reason: "contains newline" };
  if (QUOTES_RE.test(raw)) return { ok: false, reason: "contains quotes" };
  if (SHELL_META_RE.test(raw)) return { ok: false, reason: "contains shell metacharacter" };

  const normalized = raw.trim().replace(/\s+/g, " ");
  if (!normalized) return { ok: false, reason: "empty prefix" };

  const tokens = normalized.split(" ");
  if (tokens.some((t) => ENV_ASSIGN_RE.test(t))) {
    return { ok: false, reason: "contains env assignment" };
  }

  const denied = matchingDenyPrefix(tokens);
  if (denied) {
    return { ok: false, reason: `matches denied prefix "${denied}"` };
  }

  const runner = matchAllowedRunnerTokens(tokens);
  if ("reason" in runner) {
    return { ok: false, reason: runner.reason };
  }

  for (const arg of tokens.slice(runner.runnerLen)) {
    if (!ARG_TOKEN_RE.test(arg)) {
      return { ok: false, reason: `disallowed character in argument "${arg}"` };
    }
  }

  return { ok: true, normalized };
}

/** Validate and whitespace-normalize allowlist command prefixes. */
export function sanitizeAllow(prefixes: string[]): SanitizeAllowResult {
  const allowed: string[] = [];
  const rejected: RejectedPrefix[] = [];
  const seen = new Set<string>();

  for (const prefix of prefixes) {
    const res = validatePrefix(prefix);
    if (!res.ok) {
      rejected.push({ prefix, reason: res.reason });
      continue;
    }
    if (!seen.has(res.normalized)) {
      seen.add(res.normalized);
      allowed.push(res.normalized);
    }
  }

  return { allowed, rejected };
}

function splitShellSegments(input: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && i + 1 < input.length) {
        cur += input[++i];
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }

    if (ch === "\\" && i + 1 < input.length) {
      cur += ch + input[++i];
      continue;
    }

    if (ch === "\r" || ch === "\n" || ch === ";") {
      segments.push(cur);
      cur = "";
      if (ch === "\r" && input[i + 1] === "\n") i++;
      continue;
    }

    if (ch === "&" && input[i + 1] === "&") {
      segments.push(cur);
      cur = "";
      i++;
      continue;
    }

    if (ch === "|" && input[i + 1] === "|") {
      segments.push(cur);
      cur = "";
      i++;
      continue;
    }

    if (ch === "|") {
      segments.push(cur);
      cur = "";
      continue;
    }

    cur += ch;
  }

  segments.push(cur);
  return segments;
}

/**
 * Derive sanitized allowed command prefixes from a brief TEST line (e.g. "cd kb && bun test && bun run typecheck"),
 * dropping cd segments and appending GIT_READONLY.
 */
export function allowFromTest(test: string): SanitizeAllowResult {
  const candidates: string[] = [];

  for (const part of splitShellSegments(test)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === "cd" || /^cd\s/.test(trimmed)) continue;
    candidates.push(trimmed);
  }

  const { allowed, rejected } = sanitizeAllow(candidates);
  const seen = new Set(allowed);
  for (const gitCmd of GIT_READONLY) {
    if (!seen.has(gitCmd)) {
      seen.add(gitCmd);
      allowed.push(gitCmd);
    }
  }

  return { allowed, rejected };
}

/** Check whether a shell command contains no metacharacters/denies and matches an allowed token prefix. */
export function isAllowed(command: string, allow: string[]): boolean {
  if (NEWLINE_RE.test(command) || QUOTES_RE.test(command) || SHELL_META_RE.test(command)) {
    return false;
  }

  const trimmed = command.trim();
  if (!trimmed) return false;

  const cmdTokens = trimmed.split(/\s+/);
  if (cmdTokens.some((t) => ENV_ASSIGN_RE.test(t))) return false;
  if (matchingDenyPrefix(cmdTokens) !== null) return false;

  return allow.some((rawPrefix) => {
    if (NEWLINE_RE.test(rawPrefix) || QUOTES_RE.test(rawPrefix) || SHELL_META_RE.test(rawPrefix)) {
      return false;
    }
    const prefixTokens = rawPrefix.trim().split(/\s+/).filter(Boolean);
    if (prefixTokens.length === 0) return false;
    return tokensStartWith(cmdTokens, prefixTokens);
  });
}
