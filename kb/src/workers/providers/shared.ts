import { tmpdir } from "node:os";
import type { RunRequest, RunResult, RunStatus } from "../types.ts";
import { spawnProcess } from "./spawn.ts";

/** Model label meaning "let the CLI use its own configured default": no --model flag is passed. */
export const CLI_DEFAULT_MODEL = "default";

/** `--model m` unless the CLI default was asked for. */
export function modelArgs(flag: string, model: string): string[] {
  return model === CLI_DEFAULT_MODEL ? [] : [flag, model];
}

export async function detectBinary(bin: string): Promise<{ available: boolean; version?: string }> {
  const res = await spawnProcess([bin, "--version"], { cwd: tmpdir(), timeoutS: 10 });
  if (res.spawnError || res.timedOut || res.code !== 0) return { available: false };
  const version = res.stdout.trim().split("\n")[0]?.trim();
  return version ? { available: true, version } : { available: true };
}

function isValidJson(text: string): boolean {
  if (!text) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function findBalancedBraceSpans(text: string): string[] {
  const spans: string[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] !== "{") {
      i++;
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }

    if (end !== -1) {
      spans.push(text.slice(i, end + 1));
      i = end + 1;
    } else {
      i++;
    }
  }

  return spans;
}

/**
 * Extract JSON text by trying each fenced code block in order until one parses as JSON,
 * then the whole text, then the first balanced {...} span.
 */
export function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  const fenceRe = /```(?:[^\n`]*\r?\n|json\b[ \t]*)?([\s\S]*?)```/gi;
  const blocks: string[] = [];
  for (const match of trimmed.matchAll(fenceRe)) {
    const content = match[1].trim();
    blocks.push(content);
    if (isValidJson(content)) return content;
  }

  if (isValidJson(trimmed)) return trimmed;

  const spans = findBalancedBraceSpans(trimmed);
  for (const span of spans) {
    if (isValidJson(span)) return span;
  }

  if (spans.length > 0) return spans[0];
  if (blocks.length > 0) return blocks[0];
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
  const unavailableRe =
    patterns.unavailable ??
    /\b(?:not available|unavailable|unknown model)\b|no longer supported|ineligible|model_not_found/i;
  const authRe =
    patterns.auth ??
    /auth|oauth|login|sign[- ]in|unauthorized|api[_ -]?key|credential/i;
  const quotaRe =
    patterns.quota ??
    /quota|rate limit|\b429\b|resource_exhausted|usage limit|premium(?!Requests)/i; // premiumRequests is a usage-stats key, not a quota message

  if (unavailableRe.test(msg)) return "unavailable";
  if (authRe.test(msg)) return "auth";
  if (quotaRe.test(msg)) return "quota";
  return "failed";
}

export interface SchemaEmulationOptions {
  supportsResume?: boolean;
}

export async function runWithSchemaEmulation(
  req: RunRequest,
  execute: (prompt: string, resume?: string) => Promise<RunResult>,
  opts: SchemaEmulationOptions = {},
): Promise<RunResult> {
  if (!req.schema) return execute(req.prompt, req.resume);

  const first = await execute(buildSchemaPrompt(req.prompt, req.schema), req.resume);
  if (first.status !== "ok") return first;

  if (first.data !== undefined && first.data !== null) {
    return first;
  }

  const parsed = parseJsonText(first.text);
  if (parsed.ok) {
    return { ...first, data: parsed.data };
  }

  const repairResume = opts.supportsResume && first.conversationId ? first.conversationId : undefined;
  const second = await execute(buildRepairPrompt(req.schema, parsed.error, first.text), repairResume);
  const tokens = {
    input: first.tokens.input + second.tokens.input,
    output: first.tokens.output + second.tokens.output,
  };
  const durationS = first.durationS + second.durationS;
  const conversationId = second.conversationId ?? repairResume;

  if (second.status !== "ok") {
    return {
      ...second,
      tokens,
      durationS,
      ...(conversationId ? { conversationId } : {}),
    };
  }

  if (second.data !== undefined && second.data !== null) {
    return {
      ...second,
      tokens,
      durationS,
      ...(conversationId ? { conversationId } : {}),
    };
  }

  const repaired = parseJsonText(second.text);
  if (repaired.ok) {
    return {
      ...second,
      data: repaired.data,
      tokens,
      durationS,
      ...(conversationId ? { conversationId } : {}),
    };
  }

  return {
    status: "failed",
    provider: second.provider,
    model: second.model,
    text: second.text,
    tokens,
    durationS,
    ...(conversationId ? { conversationId } : {}),
    error: `JSON parse failed after repair retry: ${repaired.error}`,
  };
}
