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
 * Falls back to JSON in the response text when structured_output is missing; throws (with what agy did say)
 * unless status is "SUCCESS" and one of the two holds an object. All flags go BEFORE -p.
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
  if (res.status !== "SUCCESS") {
    throw new Error(`agy ${res.status ?? "error"}: ${String(res.response ?? err).slice(0, 500)}`);
  }
  const data = res.structured_output ?? jsonFromText(res.response);
  if (!data) throw new Error(`agy SUCCESS without structured_output: ${describe(res, err)}`);
  return {
    data: data as T,
    tokens: { input: res.usage?.input_tokens ?? 0, output: res.usage?.output_tokens ?? 0 },
  };
}

/** The JSON object in a free-text response (bare or in a ``` fence), or null. */
export function jsonFromText(text: unknown): object | null {
  if (typeof text !== "string") return null;
  const fenced = text.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/);
  const candidates = [text.trim(), fenced?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const c of candidates) {
    if (!c) continue;
    try {
      const v = JSON.parse(c);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}

/** One line with what agy did say, so a failure shows its cause instead of an empty "agy SUCCESS:". */
function describe(res: any, err: string): string {
  const parts: string[] = [];
  if (res.conversation_id) parts.push(`conversation ${res.conversation_id}`);
  const denied = [...new Set((res.denied_actions ?? []).map((d: any) => d.display_name || d.action || "?"))];
  if (denied.length) parts.push(`denied ${denied.join(", ")}`);
  parts.push(`response ${JSON.stringify(String(res.response ?? "").slice(0, 300))}`);
  if (err.trim()) parts.push(`stderr ${JSON.stringify(err.trim().slice(0, 300))}`);
  const { response: _r, usage: _u, conversation_id: _c, status: _s, ...rest } = res;
  if (Object.keys(rest).length) parts.push(`other ${JSON.stringify(rest).slice(0, 300)}`);
  return parts.join("; ");
}
