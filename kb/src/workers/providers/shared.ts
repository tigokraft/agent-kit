import { tmpdir } from "node:os";
import type { RunRequest, RunResult, RunStatus } from "../types.ts";
import { spawnProcess } from "./spawn.ts";

export async function detectBinary(bin: string): Promise<{ available: boolean; version?: string }> {
  const res = await spawnProcess([bin, "--version"], { cwd: tmpdir(), timeoutS: 10 });
  if (res.spawnError || res.timedOut || res.code !== 0) return { available: false };
  const version = res.stdout.trim().split("\n")[0]?.trim();
  return version ? { available: true, version } : { available: true };
}

export function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const fullFence = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fullFence) return fullFence[1].trim();
  const embedded = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  if (embedded) return embedded[1].trim();
  return trimmed;
}

export function parseJsonText(text: string): { ok: true; data: unknown } | { ok: false; error: string } {
  const cleaned = stripCodeFences(text);
  if (!cleaned) return { ok: false, error: "Empty response" };
  try {
    const data: unknown = JSON.parse(cleaned);
    return { ok: true, data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export function buildSchemaPrompt(prompt: string, schema: object): string {
  return `${prompt}\n\nReturn only JSON matching this JSON Schema:\n${JSON.stringify(schema)}`;
}

export function buildRepairPrompt(schema: object, parseError: string, previousText: string): string {
  return [
    "Your previous response could not be parsed as valid JSON.",
    `Parse error: ${parseError}`,
    "Return only JSON matching this JSON Schema:",
    JSON.stringify(schema),
    "",
    "Previous response:",
    previousText.slice(0, 2000),
  ].join("\n");
}

export function classifyStatus(
  msg: string,
  patterns: { unavailable?: RegExp; auth?: RegExp; quota?: RegExp } = {},
): RunStatus {
  const unavailableRe = patterns.unavailable ?? /not available|no longer supported|model_not_found/i;
  const authRe = patterns.auth ?? /auth|login|sign in|oauth|unauthorized|credential|api key/i;
  const quotaRe = patterns.quota ?? /rate limit|quota|premium|429|resource_exhausted/i;
  if (unavailableRe.test(msg)) return "unavailable";
  if (authRe.test(msg)) return "auth";
  if (quotaRe.test(msg)) return "quota";
  return "failed";
}

export async function runWithSchemaEmulation(
  req: RunRequest,
  execute: (prompt: string) => Promise<RunResult>,
): Promise<RunResult> {
  if (!req.schema) return execute(req.prompt);

  const first = await execute(buildSchemaPrompt(req.prompt, req.schema));
  if (first.status !== "ok") return first;

  const parsed = parseJsonText(first.text);
  if (parsed.ok) {
    return { ...first, data: parsed.data };
  }

  const second = await execute(buildRepairPrompt(req.schema, parsed.error, first.text));
  const tokens = {
    input: first.tokens.input + second.tokens.input,
    output: first.tokens.output + second.tokens.output,
  };
  const durationS = first.durationS + second.durationS;

  if (second.status !== "ok") {
    return { ...second, tokens, durationS };
  }

  const repaired = parseJsonText(second.text);
  if (repaired.ok) {
    return { ...second, data: repaired.data, tokens, durationS };
  }

  return {
    status: "failed",
    provider: second.provider,
    model: second.model,
    text: second.text,
    tokens,
    durationS,
    ...(second.conversationId ? { conversationId: second.conversationId } : {}),
    error: `JSON parse failed after repair retry: ${repaired.error}`,
  };
}
