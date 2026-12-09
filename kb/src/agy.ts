// Thin wrapper around headless Antigravity (agy) print mode with JSON output + JSON schema.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { kbHome } from "./store.ts";

export const DEFAULT_MODEL = process.env.KB_AGY_MODEL || "gemini-4-hydrogen-medium";

export interface AgyJsonOptions {
  model?: string;
  /** Working directory. Default: an empty scratch dir (~/.kb/tmp/agy-work) so agy gets no workspace access. */
  cwd?: string;
  timeoutS?: number;
}

export interface AgyJsonResult<T> {
  data: T;
  tokens: { input: number; output: number };
}

/** The agy binary (override with AGY_BIN, used by the tests). */
export function agyBin(): string {
  return process.env.AGY_BIN || "agy";
}

export function scratchDir(): string {
  const d = join(kbHome(), "tmp", "agy-work");
  mkdirSync(d, { recursive: true });
  return d;
}

/**
 * Run one prompt through `agy -p`, expecting {status, response, structured_output, usage} on stdout.
 * Throws unless status is "SUCCESS" and structured_output is present. All flags go BEFORE -p.
 */
export async function agyJson<T>(prompt: string, schema: object, opts: AgyJsonOptions = {}): Promise<AgyJsonResult<T>> {
  const args = [
    "--model",
    opts.model ?? DEFAULT_MODEL,
    "--mode",
    "plan",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(schema),
    "--print-timeout",
    `${opts.timeoutS ?? 600}s`,
    "-p",
    prompt,
  ];
  const proc = Bun.spawn([agyBin(), ...args], { cwd: opts.cwd ?? scratchDir(), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  let res: any;
  try {
    res = JSON.parse(out);
  } catch {
    throw new Error(`agy exit ${code}: ${(err || out).slice(0, 500)}`);
  }
  if (res.status !== "SUCCESS" || !res.structured_output) {
    throw new Error(`agy ${res.status ?? "error"}: ${String(res.response ?? err).slice(0, 500)}`);
  }
  return {
    data: res.structured_output as T,
    tokens: { input: res.usage?.input_tokens ?? 0, output: res.usage?.output_tokens ?? 0 },
  };
}
