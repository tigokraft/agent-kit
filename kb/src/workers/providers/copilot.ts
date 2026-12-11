import { denyPrefixes, sanitizeAllow } from "../allowlist.ts";
import type { Provider, RunRequest, RunResult } from "../types.ts";
import { classifyStatus, detectBinary, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

/** Copilot picks the model itself; a pinned name goes stale (and the account default may be unavailable). */
export const COPILOT_DEFAULT_MODEL = "auto";

interface CopilotEvent {
  type?: unknown;
  sessionId?: unknown;
  content?: unknown;
  message?: unknown;
  error?: unknown;
  is_error?: unknown;
  exitCode?: unknown;
  data?: {
    sessionId?: unknown;
    content?: unknown;
    message?: unknown;
    text?: unknown;
    error?: unknown;
    usage?: Record<string, unknown>;
  };
  usage?: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function combineText(...parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join("\n");
}

function extractErrorText(err: unknown): { hasError: boolean; message: string } {
  if (err === undefined || err === null || err === false) return { hasError: false, message: "" };
  if (typeof err === "string") return { hasError: true, message: err };
  if (isPlainObject(err)) {
    if (typeof err.message === "string" && err.message) return { hasError: true, message: err.message };
    if (typeof err.error === "string" && err.error) return { hasError: true, message: err.error };
    return { hasError: true, message: JSON.stringify(err) };
  }
  return { hasError: true, message: String(err) };
}

function formatRejectedAllow(rejected: Array<{ prefix: string; reason: string }>): string | undefined {
  if (rejected.length === 0) return undefined;
  return `rejected allow prefixes: ${rejected.map((r) => `${r.prefix} (${r.reason})`).join(", ")}`;
}

function attachNote(result: RunResult, note: string | undefined): RunResult {
  if (!note) return result;
  return {
    ...result,
    error: result.error ? `${result.error}; ${note}` : note,
  };
}

function resolveModel(req: RunRequest): string {
  return req.model || process.env.KB_COPILOT_MODEL || COPILOT_DEFAULT_MODEL;
}

function buildCopilotArgsWithAllow(
  req: RunRequest,
  model: string,
  allowed: string[],
  promptOverride?: string,
): string[] {
  // Never pass --allow-all (or similar); deny url tools in all modes.
  const args = ["-p", promptOverride ?? req.prompt, "--output-format", "json", "-s", "--model", model];
  // "auto" lets Copilot choose the model, and such a model rejects an explicit reasoning effort.
  if (req.effort && model !== "auto") args.push("--reasoning-effort", req.effort);
  if (req.resume) args.push("--resume", req.resume);

  if (req.mode === "code") {
    args.push("--allow-tool", "write");
    // Copilot --help documents 'shell(npm:*)' / 'shell(git:*)' for allow rules and 'shell(git push)' for deny rules.
    for (const prefix of allowed) {
      args.push("--allow-tool", `shell(${prefix}:*)`);
    }
    for (const bad of denyPrefixes()) {
      args.push("--deny-tool", `shell(${bad})`);
    }
    args.push("--deny-tool", "url");
  } else {
    args.push("--deny-tool", "shell", "--deny-tool", "write", "--deny-tool", "url");
  }

  return args;
}

export function buildCopilotArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  const allowed = req.mode === "code" ? sanitizeAllow(req.allow ?? []).allowed : [];
  return buildCopilotArgsWithAllow(req, model, allowed, promptOverride);
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (isPlainObject(part)) {
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
      }
      return "";
    })
    .join("");
}

function readTokens(usage: unknown, current: { input: number; output: number }): void {
  if (!isPlainObject(usage)) return;
  const rawIn = usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens;
  const rawOut = usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens;
  if (typeof rawIn === "number") current.input = rawIn;
  if (typeof rawOut === "number") current.output = rawOut;
}

async function runCopilotOnce(
  req: RunRequest,
  model: string,
  prompt: string,
  allowed: string[],
): Promise<RunResult> {
  const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
  const bin = copilotProvider.bin();
  const res = await spawnProcess([bin, ...buildCopilotArgsWithAllow(req, model, allowed, prompt)], {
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
  let sawError = false;
  let parsedAny = false;

  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: CopilotEvent;
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (!isPlainObject(raw)) continue;
      ev = raw as CopilotEvent;
      parsedAny = true;
    } catch {
      continue;
    }

    const evData = isPlainObject(ev.data) ? ev.data : undefined;

    if (ev.type === "session.start" && typeof evData?.sessionId === "string") {
      sessionId = evData.sessionId;
    } else if (!sessionId && typeof ev.sessionId === "string") {
      sessionId = ev.sessionId;
    }

    readTokens(ev.usage, tokens);
    readTokens(evData?.usage, tokens);

    if (ev.type === "assistant.message") {
      const contentText =
        extractContentText(evData?.content ?? ev.content) ||
        (typeof evData?.text === "string" ? evData.text : "");
      lastAssistantText = contentText;
    }

    // A failed tool call (bad path, denied tool) is the agent's to recover from; only session-level errors fail the run.
    if (typeof ev.type === "string" && ev.type.startsWith("tool.")) continue;

    const evErr = extractErrorText(ev.error);
    const dataErr = extractErrorText(evData?.error);
    const hasFailedExit = typeof ev.exitCode === "number" && ev.exitCode !== 0;
    if (
      ev.type === "session.error" ||
      ev.type === "error" ||
      evErr.hasError ||
      dataErr.hasError ||
      ev.is_error === true ||
      hasFailedExit
    ) {
      sawError = true;
      const msg =
        evErr.message ||
        dataErr.message ||
        (typeof evData?.message === "string" ? evData.message : "") ||
        (typeof ev.message === "string" ? ev.message : "") ||
        (evData ? JSON.stringify(evData) : JSON.stringify(ev));
      if (msg) lastError = msg;
    }
  }

  const combinedOutput = combineText(res.stderr, res.stdout);

  if (sawError || res.code !== 0 || !parsedAny || !lastAssistantText) {
    const classifyText = combineText(lastError, res.stderr, res.stdout);
    const errText =
      combineText(lastError, res.stderr) ||
      (combinedOutput
        ? `copilot exit ${res.code}: ${combinedOutput}`
        : `copilot produced no assistant text (exit ${res.code})`);
    return {
      status: classifyText ? classifyStatus(classifyText) : "failed",
      provider: copilotProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(sessionId ? { conversationId: sessionId } : {}),
      error: errText.slice(0, 500),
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
    if (model.trimStart().startsWith("-")) {
      return {
        status: "failed",
        provider: this.name,
        model,
        text: "",
        tokens: { input: 0, output: 0 },
        durationS: 0,
        error: "invalid model",
      };
    }

    const allowInfo = req.mode === "code" ? sanitizeAllow(req.allow ?? []) : { allowed: [], rejected: [] };
    const rejectedNote = formatRejectedAllow(allowInfo.rejected);
    const result = await runWithSchemaEmulation(req, (prompt) =>
      runCopilotOnce(req, model, prompt, allowInfo.allowed),
    );
    return attachNote(result, rejectedNote);
  },
};
