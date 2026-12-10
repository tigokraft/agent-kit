// unverified: written without the binary installed
import type { Provider, RunRequest, RunResult } from "../types.ts";
import { classifyStatus, detectBinary, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

export const CODEX_DEFAULT_MODEL = "o4-mini";

interface CodexEvent {
  type?: unknown;
  thread_id?: unknown;
  session_id?: unknown;
  message?: unknown;
  response?: unknown;
  result?: unknown;
  text?: unknown;
  item?: {
    type?: unknown;
    text?: unknown;
    content?: unknown;
  };
  error?: { message?: unknown } | unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
}

function resolveModel(req: RunRequest): string {
  return req.model || process.env.KB_CODEX_MODEL || CODEX_DEFAULT_MODEL;
}

export function buildCodexArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  const sandbox = req.mode === "code" ? "workspace-write" : "read-only";
  return ["exec", promptOverride ?? req.prompt, "--json", "--model", model, "--sandbox", sandbox];
}

async function runCodexOnce(req: RunRequest, model: string, prompt: string): Promise<RunResult> {
  const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
  const bin = codexProvider.bin();
  const res = await spawnProcess([bin, ...buildCodexArgs(req, model, prompt)], {
    cwd: req.cwd,
    timeoutS,
  });
  const tokens = { input: 0, output: 0 };

  if (res.spawnError) {
    return {
      status: isEnoent(res.spawnError) ? "unavailable" : "failed",
      provider: codexProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      error: res.spawnError.message,
    };
  }

  if (res.timedOut) {
    return {
      status: "timeout",
      provider: codexProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      error: `codex timed out after ${timeoutS}s`,
    };
  }

  let conversationId: string | undefined;
  let lastText = "";
  let lastError = "";
  let parsedAny = false;

  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: CodexEvent;
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      ev = raw as CodexEvent;
      parsedAny = true;
    } catch {
      continue;
    }

    if (typeof ev.thread_id === "string") conversationId = ev.thread_id;
    else if (typeof ev.session_id === "string") conversationId = ev.session_id;

    if (typeof ev.usage?.input_tokens === "number") tokens.input = ev.usage.input_tokens;
    if (typeof ev.usage?.output_tokens === "number") tokens.output = ev.usage.output_tokens;

    if (ev.item && typeof ev.item.text === "string") {
      lastText = ev.item.text;
    } else if (typeof ev.response === "string") {
      lastText = ev.response;
    } else if (typeof ev.result === "string") {
      lastText = ev.result;
    } else if (typeof ev.text === "string") {
      lastText = ev.text;
    }

    if (ev.type === "error" || ev.type === "turn.failed" || ev.error) {
      if (typeof ev.error === "string") lastError = ev.error;
      else if (ev.error && typeof ev.error === "object" && typeof (ev.error as Record<string, unknown>).message === "string") {
        lastError = (ev.error as Record<string, unknown>).message as string;
      } else if (typeof ev.message === "string") {
        lastError = ev.message;
      }
    }
  }

  if (lastError) {
    return {
      status: classifyStatus(lastError),
      provider: codexProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: lastError.slice(0, 500),
    };
  }

  if (!parsedAny || (!lastText && res.code !== 0) || !lastText) {
    const errText = (res.stderr || res.stdout).trim();
    return {
      status: errText ? classifyStatus(errText) : "failed",
      provider: codexProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: errText ? `codex exit ${res.code}: ${errText.slice(0, 500)}` : `codex produced no text (exit ${res.code})`,
    };
  }

  return {
    status: "ok",
    provider: codexProvider.name,
    model,
    text: lastText,
    tokens,
    durationS: res.durationS,
    ...(conversationId ? { conversationId } : {}),
  };
}

export const codexProvider: Provider = {
  name: "codex",
  capabilities: {
    json: true,
    schema: false,
    edits: true,
    shell: false,
    resume: false,
  },
  bin(): string {
    return process.env.CODEX_BIN || "codex";
  },
  detect(): Promise<{ available: boolean; version?: string }> {
    return detectBinary(this.bin());
  },
  async run(req: RunRequest): Promise<RunResult> {
    const model = resolveModel(req);
    return runWithSchemaEmulation(req, (prompt) => runCodexOnce(req, model, prompt));
  },
};
