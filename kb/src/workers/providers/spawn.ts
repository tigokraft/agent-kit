import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import type { Readable } from "node:stream";

export const DEFAULT_TIMEOUT_S = 900;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DRAIN_TIMEOUT_MS = 2000;

export interface SpawnOptions {
  cwd: string;
  timeoutS?: number;
  env?: Record<string, string | undefined>;
}

export interface SpawnError extends Error {
  code?: string;
}

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
  durationS: number;
  timedOut: boolean;
  truncated: boolean;
  spawnError?: SpawnError;
}

const EXACT_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "TERM",
  "TMPDIR",
  "SHELL",
  "GH_HOST",
]);

const ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "COPILOT_",
  "GEMINI_",
  "OPENAI_",
  "OPENCODE_",
  "CODEX_",
  "AGY_",
  "KB_",
  "XDG_",
];

const BLOCKED_ENV_KEYS = new Set(["COPILOT_ALLOW_ALL"]);

/** Return a scrubbed worker environment merged with optional overrides. */
export function workerEnv(extra?: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [key, val] of Object.entries(process.env)) {
    if (typeof val !== "string") continue;
    if (BLOCKED_ENV_KEYS.has(key)) continue;
    if (EXACT_ENV_KEYS.has(key) || ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      out[key] = val;
    }
  }

  if (extra) {
    for (const [key, val] of Object.entries(extra)) {
      if (val === undefined) delete out[key];
      else out[key] = val;
    }
  }

  return out;
}

export function isEnoent(err: SpawnError | undefined): boolean {
  if (!err) return false;
  if (err.code === "ECWD" || /^cwd not found:/i.test(err.message)) return false;
  return err.code === "ENOENT" || /ENOENT|no such file|not found/i.test(err.message);
}

interface StreamCapture {
  done: Promise<void>;
  destroy: () => void;
  result: () => { text: string; truncated: boolean };
}

function captureStream(stream: Readable | null, maxBytes: number): StreamCapture {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  let finished = false;
  let resolveDone!: () => void;

  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finish = () => {
    if (finished) return;
    finished = true;
    resolveDone();
  };

  if (!stream) {
    finish();
  } else {
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (bytes >= maxBytes) {
        truncated = true;
        return;
      }
      if (bytes + buf.length > maxBytes) {
        chunks.push(buf.subarray(0, maxBytes - bytes));
        bytes = maxBytes;
        truncated = true;
        return;
      }
      chunks.push(buf);
      bytes += buf.length;
    });
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", finish);
  }

  return {
    done,
    destroy() {
      try {
        stream?.destroy();
      } catch {}
      finish();
    },
    result() {
      return {
        text: Buffer.concat(chunks).toString("utf8"),
        truncated,
      };
    },
  };
}

function killProcessGroup(proc: ChildProcess): void {
  if (proc.pid && proc.pid > 0) {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    proc.kill("SIGKILL");
  } catch {}
}

function exitCodeFrom(code: number | null, signal: NodeJS.Signals | null): number {
  if (typeof code === "number") return code;
  if (signal === "SIGKILL") return 137;
  if (signal === "SIGTERM") return 143;
  return 1;
}

async function drainPipes(outCap: StreamCapture, errCap: StreamCapture): Promise<void> {
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([outCap.done, errCap.done]),
    new Promise<void>((resolve) => {
      drainTimer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
    }),
  ]);
  if (drainTimer) clearTimeout(drainTimer);
  outCap.destroy();
  errCap.destroy();
}

/**
 * Spawn a subprocess in its own process group with scrubbed env, 8 MB stream caps,
 * process-group kill on timeout, and bounded post-exit pipe draining.
 */
export async function spawnProcess(cmd: string[], opts: SpawnOptions): Promise<SpawnResult> {
  const timeoutS = opts.timeoutS ?? DEFAULT_TIMEOUT_S;
  const started = Date.now();
  const elapsed = () => (Date.now() - started) / 1000;

  if (cmd.length === 0) {
    return {
      code: 127,
      stdout: "",
      stderr: "",
      durationS: elapsed(),
      timedOut: false,
      truncated: false,
      spawnError: new Error("empty command"),
    };
  }

  let cwdIsDir = false;
  try {
    cwdIsDir = statSync(opts.cwd).isDirectory();
  } catch {}
  if (!cwdIsDir) {
    const err: SpawnError = new Error(`cwd not found: ${opts.cwd}`);
    err.code = "ECWD";
    return {
      code: 127,
      stdout: "",
      stderr: "",
      durationS: elapsed(),
      timedOut: false,
      truncated: false,
      spawnError: err,
    };
  }

  let proc: ChildProcess;
  try {
    proc = spawn(cmd[0], cmd.slice(1), {
      cwd: opts.cwd,
      env: workerEnv(opts.env),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    const spawnError = e instanceof Error ? (e as SpawnError) : (new Error(String(e)) as SpawnError);
    return {
      code: 127,
      stdout: "",
      stderr: "",
      durationS: elapsed(),
      timedOut: false,
      truncated: false,
      spawnError,
    };
  }

  const outCap = captureStream(proc.stdout, MAX_OUTPUT_BYTES);
  const errCap = captureStream(proc.stderr, MAX_OUTPUT_BYTES);

  let spawnError: SpawnError | undefined;
  let exitCode = 137;

  const procDone = new Promise<"exit" | "error">((resolve) => {
    let settled = false;
    const finish = (kind: "exit" | "error") => {
      if (settled) return;
      settled = true;
      resolve(kind);
    };
    proc.once("error", (err) => {
      spawnError = err as SpawnError;
      finish("error");
    });
    proc.once("exit", (code, signal) => {
      exitCode = exitCodeFrom(code, signal);
      finish("exit");
    });
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutP = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      killProcessGroup(proc);
      resolve("timeout");
    }, Math.max(1, Math.round(timeoutS * 1000)));
  });

  const winner = await Promise.race([procDone, timeoutP]);
  if (timer) clearTimeout(timer);

  if (winner === "error") {
    outCap.destroy();
    errCap.destroy();
    return {
      code: 127,
      stdout: "",
      stderr: "",
      durationS: elapsed(),
      timedOut: false,
      truncated: false,
      spawnError,
    };
  }

  if (winner === "timeout") {
    let exitWaitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      procDone,
      new Promise<void>((resolve) => {
        exitWaitTimer = setTimeout(resolve, 200);
      }),
    ]);
    if (exitWaitTimer) clearTimeout(exitWaitTimer);

    await drainPipes(outCap, errCap);
    const out = outCap.result();
    const err = errCap.result();
    return {
      code: exitCode,
      stdout: out.text,
      stderr: err.text,
      durationS: elapsed(),
      timedOut: true,
      truncated: out.truncated || err.truncated,
    };
  }

  await drainPipes(outCap, errCap);
  const out = outCap.result();
  const err = errCap.result();
  return {
    code: exitCode,
    stdout: out.text,
    stderr: err.text,
    durationS: elapsed(),
    timedOut: false,
    truncated: out.truncated || err.truncated,
  };
}
