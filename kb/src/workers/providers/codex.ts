// unverified: written without the binary installed; confirm codex --sandbox read-only and --ask-for-approval never
import type { Provider, RunRequest, RunResult } from "../types.ts";
import { CLI_DEFAULT_MODEL, classifyStatus, detectBinary, modelArgs, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

export const CODEX_DEFAULT_MODEL = CLI_DEFAULT_MODEL;

interface CodexItem {
  type?: unknown;
  role?: unknown;
  text?: unknown;
  content?: unknown;
}

interface CodexEvent {
  type?: unknown;
  thread_id?: unknown;
  session_id?: unknown;
  message?: unknown;
  item?: CodexItem;
  error?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
}

function resolveModel(req: RunRequest): string {
  return req.model || process.env.KB_CODEX_MODEL || CODEX_DEFAULT_MODEL;
}

function validateModel(model: string): string | null {
  return model.trimStart().startsWith("-") ? `invalid model "${model}": must not start with "-"` : null;
}

export function buildCodexArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  const modelErr = validateModel(model);
  if (modelErr) throw new Error(modelErr);
  if (req.mode === "code") {
    throw new Error("code mode disabled: cannot enforce the command allowlist");
  }
  // unverified: confirm codex --sandbox read-only and --ask-for-approval never prevent all edits and shell execution
  return [
    "exec",
    promptOverride ?? req.prompt,
    "--json",
    ...modelArgs("--model", model),
    "--sandbox",
    "read-only",
    "--ask-for-approval",
    "never",
  ];
}

function isAssistantMessageItem(item: CodexItem | undefined): item is CodexItem {
  if (!item || typeof item !== "object") return false;
  if (item.type === "agent_message" || item.type === "assistant_message") return true;
  return item.type === "message" && item.role === "assistant";
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    const partType = typeof rec.type === "string" ? rec.type : "";
    if (
      partType === "reasoning" ||
      partType === "thinking" ||
      partType.includes("tool") ||
      partType.includes("call")
    ) {
      continue;
    }
    if (typeof rec.text === "string") parts.push(rec.text);
  }
  return parts.join("");
}

function extractCodexItemText(item: CodexItem | undefined): string {
  if (!isAssistantMessageItem(item)) return "";
  if (typeof item.text === "string" && item.text.length > 0) return item.text;
  return extractContentText(item.content);
}

function extractEventError(ev: CodexEvent): string {
  if (typeof ev.error === "string" && ev.error) return ev.error;
  if (ev.error && typeof ev.error === "object") {
    const rec = ev.error as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message) return rec.message;
    return JSON.stringify(ev.error);
  }
  if (typeof ev.message === "string" && ev.message) return ev.message;
  return JSON.stringify(ev);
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
  let sawErrorEvent = false;
  const eventErrors: string[] = [];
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

    if (ev.type === "error" || ev.type === "turn.failed" || Boolean(ev.error)) {
      sawErrorEvent = true;
      eventErrors.push(extractEventError(ev));
      continue;
    }

    const itemText = extractCodexItemText(ev.item);
    if (itemText) lastText = itemText;
  }

  if (sawErrorEvent || res.code !== 0 || !parsedAny || !lastText) {
    const eventErrText = eventErrors.join("\n").trim();
    const stderrText = res.stderr.trim();
    const stdoutText = res.stdout.trim();
    const combinedErr = [eventErrText, stderrText, stdoutText].filter(Boolean).join("\n");
    const primaryErr = eventErrText || stderrText || stdoutText;
    const errorMsg = eventErrText
      ? (stderrText && !eventErrText.includes(stderrText) ? `${eventErrText} (${stderrText})` : eventErrText).slice(0, 500)
      : primaryErr
        ? `codex exit ${res.code}: ${primaryErr.slice(0, 500)}`
        : `codex produced no text (exit ${res.code})`;
    return {
      status: combinedErr ? classifyStatus(combinedErr) : "failed",
      provider: codexProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: errorMsg,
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
    edits: false,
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
    const modelErr = validateModel(model);
    if (modelErr) {
      return {
        status: "failed",
        provider: this.name,
        model,
        text: "",
        tokens: { input: 0, output: 0 },
        durationS: 0,
        error: modelErr,
      };
    }
    if (req.mode === "code") {
      return {
        status: "unavailable",
        provider: this.name,
        model,
        text: "",
        tokens: { input: 0, output: 0 },
        durationS: 0,
        error: "code mode disabled: cannot enforce the command allowlist",
      };
    }
    return runWithSchemaEmulation(req, (prompt) => runCodexOnce(req, model, prompt));
  },
};
