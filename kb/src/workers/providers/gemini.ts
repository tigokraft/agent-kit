import type { Provider, RunRequest, RunResult } from "../types.ts";
import { classifyStatus, detectBinary, runWithSchemaEmulation } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

export const GEMINI_DEFAULT_MODEL = "gemini-2.5-pro";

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

function resolveModel(req: RunRequest): string {
  return req.model || process.env.KB_GEMINI_MODEL || GEMINI_DEFAULT_MODEL;
}

export function buildGeminiArgs(req: RunRequest, model: string, promptOverride?: string): string[] {
  const approvalMode = req.mode === "code" ? "auto_edit" : "plan";
  const args = [
    "-p",
    promptOverride ?? req.prompt,
    "-o",
    "json",
    "-m",
    model,
    "--skip-trust",
    "--approval-mode",
    approvalMode,
  ];
  if (req.resume) args.push("--resume", req.resume);
  return args;
}

function classifyGeminiError(msg: string) {
  return classifyStatus(msg, {
    unavailable: /IneligibleTierError|no longer supported/i,
    auth: /auth|login|sign in|oauth|credential|unauthorized/i,
    quota: /quota|rate limit|429|resource_exhausted/i,
  });
}

function extractGeminiTokens(parsed: GeminiOutput): { input: number; output: number } {
  let input = 0;
  let output = 0;
  const models = parsed.stats?.models;
  if (models && typeof models === "object") {
    for (const entry of Object.values(models)) {
      const t = entry?.tokens;
      if (!t || typeof t !== "object") continue;
      if (typeof t.input === "number") input += t.input;
      else if (typeof t.prompt === "number") input += t.prompt;
      if (typeof t.output === "number") output += t.output;
      else if (typeof t.candidates === "number") output += t.candidates;
    }
    return { input, output };
  }
  const top = parsed.stats?.tokens;
  if (top && typeof top === "object") {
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
      if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as GeminiOutput;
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

  const combinedErr = `${res.stderr}\n${res.stdout}`.trim();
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

  let parsedErrMsg = "";
  if (typeof parsed.error === "string") {
    parsedErrMsg = parsed.error;
  } else if (parsed.error && typeof parsed.error === "object") {
    const rec = parsed.error as Record<string, unknown>;
    if (typeof rec.message === "string") parsedErrMsg = rec.message;
  }

  if (parsedErrMsg || (res.code !== 0 && !text)) {
    const msg = parsedErrMsg || combinedErr;
    return {
      status: classifyGeminiError(msg),
      provider: geminiProvider.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: msg.slice(0, 500) || `gemini exit ${res.code}`,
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
    return runWithSchemaEmulation(req, (prompt) => runGeminiOnce(req, model, prompt));
  },
};
