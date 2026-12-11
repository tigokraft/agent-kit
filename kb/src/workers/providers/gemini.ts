import type { Provider, RunRequest, RunResult } from "../types.ts";
import { CLI_DEFAULT_MODEL, classifyStatus, detectBinary, modelArgs, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

export const GEMINI_DEFAULT_MODEL = CLI_DEFAULT_MODEL;

interface GeminiModelStats {
  tokens?: {
    prompt?: unknown;
    input?: unknown;
    candidates?: unknown;
    output?: unknown;
  };
}

interface GeminiOutput {
  session_id?: unknown;
  response?: unknown;
  error?: unknown;
  stats?: {
    models?: Record<string, GeminiModelStats>;
    tokens?: {
      prompt?: unknown;
      input?: unknown;
      candidates?: unknown;
      output?: unknown;
    };
  };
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

function resolveModel(req: RunRequest): string {
  return req.model || process.env.KB_GEMINI_MODEL || GEMINI_DEFAULT_MODEL;
}

export function buildGeminiArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  // Never pass --yolo/-y; shell is denied by approval mode auto_edit in code mode (and plan in read-only modes).
  const approvalMode = req.mode === "code" ? "auto_edit" : "plan";
  const args = [
    "-p",
    promptOverride ?? req.prompt,
    "-o",
    "json",
    ...modelArgs("-m", model),
    "--skip-trust",
    "--approval-mode",
    approvalMode,
  ];
  if (req.resume) args.push("--resume", req.resume);
  return args;
}

function classifyGeminiError(msg: string) {
  return classifyStatus(msg, {
    unavailable: /IneligibleTierError|not available|no longer supported|model_not_found/i,
  });
}

function extractGeminiTokens(parsed: GeminiOutput): { input: number; output: number } {
  let input = 0;
  let output = 0;
  const stats = isPlainObject(parsed.stats) ? parsed.stats : undefined;
  const models = stats && isPlainObject(stats.models) ? stats.models : undefined;
  if (models) {
    for (const entry of Object.values(models)) {
      if (!isPlainObject(entry) || !isPlainObject(entry.tokens)) continue;
      const t = entry.tokens;
      if (typeof t.input === "number") input += t.input;
      else if (typeof t.prompt === "number") input += t.prompt;
      if (typeof t.output === "number") output += t.output;
      else if (typeof t.candidates === "number") output += t.candidates;
    }
    return { input, output };
  }
  const top = stats && isPlainObject(stats.tokens) ? stats.tokens : undefined;
  if (top) {
    if (typeof top.input === "number") input = top.input;
    else if (typeof top.prompt === "number") input = top.prompt;
    if (typeof top.output === "number") output = top.output;
    else if (typeof top.candidates === "number") output = top.candidates;
  }
  return { input, output };
}

function parseGeminiJson(stdout: string): GeminiOutput | null {
  const tryParse = (s: string): GeminiOutput | null => {
    try {
      const raw: unknown = JSON.parse(s);
      if (isPlainObject(raw)) return raw as GeminiOutput;
    } catch {}
    return null;
  };
  const direct = tryParse(stdout);
  if (direct) return direct;
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start !== -1 && end > start) return tryParse(stdout.slice(start, end + 1));
  return null;
}

async function runGeminiOnce(req: RunRequest, model: string, prompt: string): Promise<RunResult> {
  const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
  const bin = geminiProvider.bin();
  const res = await spawnProcess([bin, ...buildGeminiArgs(req, model, prompt)], {
    cwd: req.cwd,
    timeoutS,
  });
  const emptyTokens = { input: 0, output: 0 };

  if (res.spawnError) {
    return {
      status: isEnoent(res.spawnError) ? "unavailable" : "failed",
      provider: geminiProvider.name,
      model,
      text: "",
      tokens: emptyTokens,
      durationS: res.durationS,
      error: res.spawnError.message,
    };
  }

  if (res.timedOut) {
    return {
      status: "timeout",
      provider: geminiProvider.name,
      model,
      text: "",
      tokens: emptyTokens,
      durationS: res.durationS,
      error: `gemini timed out after ${timeoutS}s`,
    };
  }

  const combinedErr = combineText(res.stderr, res.stdout);
  const parsed = parseGeminiJson(res.stdout);

  if (!parsed) {
    return {
      status: classifyGeminiError(combinedErr),
      provider: geminiProvider.name,
      model,
      text: "",
      tokens: emptyTokens,
      durationS: res.durationS,
      error: combinedErr ? combinedErr.slice(0, 500) : `gemini exit ${res.code}`,
    };
  }

  const tokens = extractGeminiTokens(parsed);
  const conversationId = typeof parsed.session_id === "string" ? parsed.session_id : undefined;
  const text = typeof parsed.response === "string" ? parsed.response : "";
  const errInfo = extractErrorText(parsed.error);

  if (errInfo.hasError || res.code !== 0) {
    const classifyMsg = combineText(errInfo.message, res.stderr, res.stdout);
    const errMsg = combineText(errInfo.message, res.stderr) || combinedErr;
    return {
      status: classifyGeminiError(classifyMsg),
      provider: geminiProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: errMsg.slice(0, 500) || `gemini exit ${res.code}`,
    };
  }

  return {
    status: "ok",
    provider: geminiProvider.name,
    model,
    text,
    tokens,
    durationS: res.durationS,
    ...(conversationId ? { conversationId } : {}),
  };
}

export const geminiProvider: Provider = {
  name: "gemini",
  capabilities: {
    json: true,
    schema: false,
    edits: true,
    shell: false,
    resume: true,
  },
  bin(): string {
    return process.env.GEMINI_BIN || "gemini";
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

    return runWithSchemaEmulation(req, (prompt) => runGeminiOnce(req, model, prompt));
  },
};
