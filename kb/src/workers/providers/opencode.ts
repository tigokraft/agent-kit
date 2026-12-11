// unverified: written without the binary installed
// unverified: confirm opencode honours OPENCODE_CONFIG_CONTENT before trusting read-only
import type { Provider, RunRequest, RunResult } from "../types.ts";
import { CLI_DEFAULT_MODEL, classifyStatus, detectBinary, modelArgs, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess, workerEnv } from "./spawn.ts";

export const OPENCODE_DEFAULT_MODEL = CLI_DEFAULT_MODEL;

const OPENCODE_READONLY_CONFIG = JSON.stringify({
  permission: { edit: "deny", bash: "deny", webfetch: "deny" },
});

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

function validateModel(model: string): string | null {
  return model.trimStart().startsWith("-") ? `invalid model "${model}": must not start with "-"` : null;
}

export function buildOpencodeArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  const modelErr = validateModel(model);
  if (modelErr) throw new Error(modelErr);
  if (req.mode === "code") {
    throw new Error("code mode disabled: cannot enforce the command allowlist");
  }
  return ["run", promptOverride ?? req.prompt, "--format", "json", ...modelArgs("--model", model)];
}

function classifyOpencodeError(msg: string) {
  return classifyStatus(msg, {
    unavailable: /model\s+unavailable|not available|no longer supported|model_not_found/i,
  });
}

function extractOpencodeEventError(ev: OpencodeEvent): string {
  if (typeof ev.error === "string" && ev.error) return ev.error;
  if (ev.error && typeof ev.error === "object") {
    const rec = ev.error as Record<string, unknown>;
    const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : undefined;
    if (typeof data?.message === "string" && data.message) return data.message;
    if (typeof rec.message === "string" && rec.message) return rec.message;
    return JSON.stringify(ev.error);
  }
  if (typeof ev.message === "string" && ev.message) return ev.message;
  return JSON.stringify(ev);
}

async function runOpencodeOnce(req: RunRequest, model: string, prompt: string): Promise<RunResult> {
  const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
  const bin = opencodeProvider.bin();
  const res = await spawnProcess([bin, ...buildOpencodeArgs(req, model, prompt)], {
    cwd: req.cwd,
    timeoutS,
    env: workerEnv({ OPENCODE_CONFIG_CONTENT: OPENCODE_READONLY_CONFIG }),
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
  let sawErrorEvent = false;
  const eventErrors: string[] = [];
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

    if (ev.type === "error" || ev.type === "turn.failed" || Boolean(ev.error)) {
      sawErrorEvent = true;
      eventErrors.push(extractOpencodeEventError(ev));
      continue;
    }

    if (typeof ev.part?.text === "string") textParts.push(ev.part.text);
    else if (typeof ev.response === "string") textParts.push(ev.response);
    else if (typeof ev.text === "string") textParts.push(ev.text);
    else if (typeof ev.content === "string") textParts.push(ev.content);
  }

  const text = textParts.join("");

  if (sawErrorEvent || res.code !== 0 || !parsedAny || !text) {
    const eventErrText = eventErrors.join("\n").trim();
    const stderrText = res.stderr.trim();
    const stdoutText = res.stdout.trim();
    const combinedErr = [eventErrText, stderrText, stdoutText].filter(Boolean).join("\n");
    const primaryErr = eventErrText || stderrText || stdoutText;
    const errorMsg = eventErrText
      ? (stderrText && !eventErrText.includes(stderrText) ? `${eventErrText} (${stderrText})` : eventErrText).slice(0, 500)
      : primaryErr
        ? `opencode exit ${res.code}: ${primaryErr.slice(0, 500)}`
        : `opencode produced no text (exit ${res.code})`;
    return {
      status: combinedErr ? classifyOpencodeError(combinedErr) : "failed",
      provider: opencodeProvider.name,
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
    edits: false,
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
    return runWithSchemaEmulation(req, (prompt) => runOpencodeOnce(req, model, prompt));
  },
};
