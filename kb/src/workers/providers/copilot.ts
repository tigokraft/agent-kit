import { NEVER } from "../allowlist.ts";
import type { Provider, RunRequest, RunResult } from "../types.ts";
import { classifyStatus, detectBinary, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

export const COPILOT_DEFAULT_MODEL = "gpt-5.6-sol";

interface CopilotEvent {
  type?: unknown;
  sessionId?: unknown;
  content?: unknown;
  message?: unknown;
  data?: {
    sessionId?: unknown;
    content?: unknown;
    message?: unknown;
    text?: unknown;
    usage?: Record<string, unknown>;
  };
  usage?: Record<string, unknown>;
}

function resolveModel(req: RunRequest): string {
  return req.model || process.env.KB_COPILOT_MODEL || COPILOT_DEFAULT_MODEL;
}

export function buildCopilotArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  const args = ["-p", promptOverride ?? req.prompt, "--output-format", "json", "-s", "--model", model];
  if (req.effort) args.push("--reasoning-effort", req.effort);
  if (req.resume) args.push("--resume", req.resume);

  if (req.mode === "code") {
    args.push("--allow-tool", "write");
    // Copilot --help documents 'shell(npm:*)' / 'shell(git:*)' for allow rules and 'shell(git push)' for deny rules.
    for (const raw of req.allow ?? []) {
      const prefix = raw.trim();
      if (!prefix || NEVER.some((bad) => prefix.includes(bad))) continue;
      args.push("--allow-tool", `shell(${prefix}:*)`);
    }
    for (const bad of NEVER) {
      args.push("--deny-tool", `shell(${bad})`);
    }
  } else {
    args.push("--deny-tool", "shell", "--deny-tool", "write");
  }

  return args;
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === "string") return rec.text;
        if (typeof rec.content === "string") return rec.content;
      }
      return "";
    })
    .join("");
}

function readTokens(usage: Record<string, unknown> | undefined, current: { input: number; output: number }): void {
  if (!usage) return;
  const rawIn = usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens;
  const rawOut = usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens;
  if (typeof rawIn === "number") current.input = rawIn;
  if (typeof rawOut === "number") current.output = rawOut;
}

function classifyCopilotError(msg: string) {
  return classifyStatus(msg, {
    unavailable: /not available/i,
    auth: /auth|login|sign in/i,
    quota: /rate limit|quota|premium/i,
  });
}

async function runCopilotOnce(req: RunRequest, model: string, prompt: string): Promise<RunResult> {
  const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
  const bin = copilotProvider.bin();
  const res = await spawnProcess([bin, ...buildCopilotArgs(req, model, prompt)], {
    cwd: req.cwd,
    timeoutS,
  });
  const tokens = { input: 0, output: 0 };

  if (res.spawnError) {
    return {
      status: isEnoent(res.spawnError) ? "unavailable" : "failed",
      provider: copilotProvider.name,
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
      provider: copilotProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      error: `copilot timed out after ${timeoutS}s`,
    };
  }

  let sessionId: string | undefined;
  let lastAssistantText = "";
  let lastError = "";
  let parsedAny = false;

  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: CopilotEvent;
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      ev = raw as CopilotEvent;
      parsedAny = true;
    } catch {
      continue;
    }

    if (ev.type === "session.start" && typeof ev.data?.sessionId === "string") {
      sessionId = ev.data.sessionId;
    } else if (!sessionId && typeof ev.sessionId === "string") {
      sessionId = ev.sessionId;
    }

    readTokens(ev.usage, tokens);
    readTokens(ev.data?.usage, tokens);

    if (ev.type === "assistant.message") {
      const contentText =
        extractContentText(ev.data?.content ?? ev.content) ||
        (typeof ev.data?.text === "string" ? ev.data.text : "");
      lastAssistantText = contentText;
    }

    if (ev.type === "session.error") {
      const msg = typeof ev.data?.message === "string" ? ev.data.message : typeof ev.message === "string" ? ev.message : "";
      if (msg) lastError = msg;
    }
  }

  if (lastError) {
    return {
      status: classifyCopilotError(lastError),
      provider: copilotProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(sessionId ? { conversationId: sessionId } : {}),
      error: lastError.slice(0, 500),
    };
  }

  if (!parsedAny || (!lastAssistantText && res.code !== 0) || !lastAssistantText) {
    const errText = (res.stderr || res.stdout).trim();
    return {
      status: errText ? classifyCopilotError(errText) : "failed",
      provider: copilotProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(sessionId ? { conversationId: sessionId } : {}),
      error: errText ? `copilot exit ${res.code}: ${errText.slice(0, 500)}` : `copilot produced no assistant text (exit ${res.code})`,
    };
  }

  return {
    status: "ok",
    provider: copilotProvider.name,
    model,
    text: lastAssistantText,
    tokens,
    durationS: res.durationS,
    ...(sessionId ? { conversationId: sessionId } : {}),
  };
}

export const copilotProvider: Provider = {
  name: "copilot",
  capabilities: {
    json: true,
    schema: false,
    edits: true,
    shell: true,
    resume: true,
  },
  bin(): string {
    return process.env.COPILOT_BIN || "copilot";
  },
  detect(): Promise<{ available: boolean; version?: string }> {
    return detectBinary(this.bin());
  },
  async run(req: RunRequest): Promise<RunResult> {
    const model = resolveModel(req);
    return runWithSchemaEmulation(req, (prompt) => runCopilotOnce(req, model, prompt));
  },
};
