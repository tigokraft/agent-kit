import { setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Spawning git/bun/agy can be slow on a busy machine (Gatekeeper, Spotlight): do not fail on the 5s default.
setDefaultTimeout(60_000);

/** Real KB files (read-only sources). Tests copy them; they are skipped when the files are not there. */
export const REAL = {
  meta: join(homedir(), "dev/TarnFS/.kb/kb.jsonl"),
  server: join(homedir(), "dev/TarnFS/server/.kb/kb.jsonl"),
  global: join(homedir(), ".kb/global/kb.jsonl"),
};

export function tmp(prefix = "kbtest-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A fresh git repo with an isolated KB home (KB_HOME / KB_GLOBAL_DIR point into the sandbox). */
export function sandbox(): { repo: string; home: string; env: Record<string, string> } {
  const base = tmp();
  const repo = join(base, "repo");
  const home = join(base, "home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main", repo]);
  const env = { KB_HOME: home, KB_GLOBAL_DIR: join(home, "global") };
  return { repo, home, env };
}

export function copyKb(from: string, repo: string): string {
  mkdirSync(join(repo, ".kb"), { recursive: true });
  const dest = join(repo, ".kb", "kb.jsonl");
  copyFileSync(from, dest);
  return dest;
}

export function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

export const have = (p: string) => existsSync(p);

/**
 * A fake `agy` executable: appends its argv (one JSON array per call) to <dir>/calls.jsonl and prints the
 * contents of <dir>/response.json (or response.<n>.json for the n-th call when present) on stdout.
 */
export function mockAgy(dir: string, response: object | string, exitCode = 0): { bin: string; calls: () => string[][]; respond: (r: object | string) => void; side: (script: string) => void } {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "agy");
  writeFileSync(
    bin,
    `#!/bin/sh
d="$(dirname "$0")"
n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))
echo $n > "$d/count"
bun -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> "$d/calls.jsonl"
if [ -f "$d/side.sh" ]; then sh "$d/side.sh"; fi
if [ -f "$d/response.$n.json" ]; then cat "$d/response.$n.json"; else cat "$d/response.json"; fi
exit ${exitCode}
`,
    { mode: 0o755 },
  );
  const respond = (r: object | string) => writeFileSync(join(dir, "response.json"), typeof r === "string" ? r : JSON.stringify(r));
  respond(response);
  return {
    bin,
    respond,
    /** Shell script run by the fake agy in its cwd before answering (to simulate file edits). */
    side: (script: string) => writeFileSync(join(dir, "side.sh"), script),
    calls: () => (existsSync(join(dir, "calls.jsonl")) ? readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}
