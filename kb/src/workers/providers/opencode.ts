// unverified: written without the binary installed
import type { Provider, RunRequest, RunResult } from "../types.ts";
import { classifyStatus, detectBinary, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

export const OPENCODE_DEFAULT_MODEL = "anthropic/claude-sonnet-4-20250514";

interface OpencodeEvent {
  type?: unknown;
  sessionID?: unknown;
  session_id?: unknown;
  sessionId?: unknown;
  text?: unknown;
  response?: unknown;
  content?: unknown;
  message?: unknown;
  part?: {
    text?: unknown;
    tokens?: { input?: unknown; output?: unknown };
  };
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
  error?: unknown;
}

function resolveModel(req: RunRequest): string {
  return req.model || process.env.KB_OPENCODE_MODEL || OPENCODE_DEFAULT_MODEL;
}

export function buildOpencodeArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  return ["run", promptOverride ?? req.prompt, "--format", "json", "--model", model];
}

async function runOpencodeOnce(req: RunRequest, model: string, prompt: string): Promise<RunResult> {
  const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
  const bin = opencodeProvider.bin();
  const res = await spawnProcess([bin, ...buildOpencodeArgs(req, model, prompt)], {
    cwd: req.cwd,
    timeoutS,
  });
  const tokens = { input: 0, output: 0 };

  if (res.spawnError) {
    return {
      status: isEnoent(res.spawnError) ? "unavailable" : "failed",
      provider: opencodeProvider.name,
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
      provider: opencodeProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      error: `opencode timed out after ${timeoutS}s`,
    };
  }

  let conversationId: string | undefined;
  const textParts: string[] = [];
  let lastError = "";
  let parsedAny = false;

  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: OpencodeEvent;
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      ev = raw as OpencodeEvent;
      parsedAny = true;
    } catch {
      continue;
    }

    if (typeof ev.sessionID === "string") conversationId = ev.sessionID;
    else if (typeof ev.session_id === "string") conversationId = ev.session_id;
    else if (typeof ev.sessionId === "string") conversationId = ev.sessionId;

    if (typeof ev.part?.tokens?.input === "number") tokens.input += ev.part.tokens.input;
    if (typeof ev.part?.tokens?.output === "number") tokens.output += ev.part.tokens.output;
    if (typeof ev.usage?.input_tokens === "number") tokens.input = ev.usage.input_tokens;
    if (typeof ev.usage?.output_tokens === "number") tokens.output = ev.usage.output_tokens;

    if (typeof ev.part?.text === "string") textParts.push(ev.part.text);
    else if (typeof ev.response === "string") textParts.push(ev.response);
    else if (typeof ev.text === "string") textParts.push(ev.text);
    else if (typeof ev.content === "string") textParts.push(ev.content);

    if (ev.type === "error" || ev.error) {
      if (typeof ev.error === "string") {
        lastError = ev.error;
      } else if (ev.error && typeof ev.error === "object") {
        const rec = ev.error as Record<string, unknown>;
        const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : undefined;
        if (typeof data?.message === "string") lastError = data.message;
        else if (typeof rec.message === "string") lastError = rec.message;
      } else if (typeof ev.message === "string") {
        lastError = ev.message;
      }
    }
  }

  const text = textParts.join("");

  if (lastError) {
    return {
      status: classifyStatus(lastError),
      provider: opencodeProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: lastError.slice(0, 500),
    };
  }

  if (!parsedAny || (!text && res.code !== 0) || !text) {
    const errText = (res.stderr || res.stdout).trim();
    return {
      status: errText ? classifyStatus(errText) : "failed",
      provider: opencodeProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: errText ? `opencode exit ${res.code}: ${errText.slice(0, 500)}` : `opencode produced no text (exit ${res.code})`,
    };
  }

  return {
    status: "ok",
    provider: opencodeProvider.name,
    model,
    text,
    tokens,
    durationS: res.durationS,
    ...(conversationId ? { conversationId } : {}),
  };
}

export const opencodeProvider: Provider = {
  name: "opencode",
  capabilities: {
    json: true,
    schema: false,
    edits: true,
    shell: false,
    resume: false,
  },
  bin(): string {
    return process.env.OPENCODE_BIN || "opencode";
  },
  detect(): Promise<{ available: boolean; version?: string }> {
    return detectBinary(this.bin());
  },
  async run(req: RunRequest): Promise<RunResult> {
    const model = resolveModel(req);
    return runWithSchemaEmulation(req, (prompt) => runOpencodeOnce(req, model, prompt));
  },
};
