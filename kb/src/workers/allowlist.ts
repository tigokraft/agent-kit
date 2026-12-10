/** Command patterns that must never be allowed in worker shell execution. */
export const NEVER: readonly string[] = [
  "git push",
  "curl",
  "wget",
  "npm install",
  "bun add",
  "pip install",
  "rm -rf /",
];

const READ_ONLY_GIT: readonly string[] = [
  "git status",
  "git diff",
  "git log",
  "git show",
];

function containsNever(command: string): boolean {
  const norm = command.replace(/\s+/g, " ");
  return NEVER.some((pat) => command.includes(pat) || norm.includes(pat));
}

/**
 * Derive allowed command prefixes from a brief TEST line (e.g. "cd kb && bun test && bun run typecheck"),
 * always including read-only git inspection commands.
 */
export function allowFromTest(test: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (cmd: string) => {
    if (!cmd || seen.has(cmd)) return;
    seen.add(cmd);
    out.push(cmd);
  };

  for (const part of test.split(/&&|\|\||[;|]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === "cd" || /^cd\s/.test(trimmed)) continue;
    if (containsNever(trimmed)) continue;
    add(trimmed);
  }
  for (const gitCmd of READ_ONLY_GIT) add(gitCmd);
  return out;
}

/** Check whether a shell command matches an allowed prefix and contains no NEVER pattern. */
export function isAllowed(command: string, allow: string[]): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  if (containsNever(cmd)) return false;

  return allow.some((rawPrefix) => {
    const prefix = rawPrefix.trim();
    if (!prefix) return false;
    if (cmd === prefix) return true;
    return cmd.startsWith(prefix) && /^\s/.test(cmd.slice(prefix.length));
  });
}
