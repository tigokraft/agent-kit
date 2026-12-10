export const DEFAULT_TIMEOUT_S = 900;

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
  spawnError?: SpawnError;
}

export function isEnoent(err: SpawnError | undefined): boolean {
  if (!err) return false;
  return err.code === "ENOENT" || /ENOENT|no such file|not found/i.test(err.message);
}

/** Spawn a subprocess with cwd, piped stdout/stderr, kill timer at timeoutS, and duration measurement. */
export async function spawnProcess(cmd: string[], opts: SpawnOptions): Promise<SpawnResult> {
  const timeoutS = opts.timeoutS ?? DEFAULT_TIMEOUT_S;
  const started = Date.now();
  const elapsed = () => (Date.now() - started) / 1000;

  let proc;
  try {
    proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: (opts.env ?? process.env) as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    const spawnError = e instanceof Error ? (e as SpawnError) : (new Error(String(e)) as SpawnError);
    return { code: 127, stdout: "", stderr: "", durationS: elapsed(), timedOut: false, spawnError };
  }

  const stdoutP = new Response(proc.stdout).text().catch(() => "");
  const stderrP = new Response(proc.stderr).text().catch(() => "");

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutP = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      resolve("timeout");
    }, Math.max(1, Math.round(timeoutS * 1000)));
  });

  const winner = await Promise.race([proc.exited.then((code) => ({ kind: "exit" as const, code })), timeoutP]);
  if (timer) clearTimeout(timer);

  if (winner === "timeout") {
    const code = await Promise.race([
      proc.exited,
      new Promise<number>((r) => setTimeout(() => r(137), 100)),
    ]);
    const [stdout, stderr] = await Promise.race([
      Promise.all([stdoutP, stderrP]),
      new Promise<[string, string]>((r) => setTimeout(() => r(["", ""]), 50)),
    ]);
    return { code, stdout, stderr, durationS: elapsed(), timedOut: true };
  }

  const [stdout, stderr] = await Promise.all([stdoutP, stderrP]);
  return { code: winner.code, stdout, stderr, durationS: elapsed(), timedOut: false };
}
