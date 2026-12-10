import { tmpdir } from "node:os";
import { jsonFromText } from "../../agy.ts";
import type { Provider, RunRequest, RunResult, RunStatus } from "../types.ts";
import { classifyStatus } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

export const AGY_DEFAULT_MODEL = "gemini-4-hydrogen-medium";

interface AgyOutput {
  conversation_id?: unknown;
  status?: unknown;
  response?: unknown;
  error?: unknown;
  structured_output?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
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
  if (req.model) return req.model;
  if (req.effort) return `gemini-4-hydrogen-${req.effort}`;
  return AGY_DEFAULT_MODEL;
}

export function buildAgyArgs(req: RunRequest, model: string, timeoutS: number): string[] {
  const mode = req.mode === "code" ? "accept-edits" : "plan";
  const args = ["--model", model, "--mode", mode, "--output-format", "json"];
  if (req.schema) args.push("--json-schema", JSON.stringify(req.schema));
  args.push("--print-timeout", `${timeoutS}s`);
  if (req.resume) args.push("--conversation", req.resume);
  args.push("-p", req.prompt);
  return args;
}

function classifyFailure(errText: string, durationS: number): RunStatus {
  const trimmed = errText.trim();
  if (durationS < 10 && trimmed === "") return "quota";
  return classifyStatus(trimmed);
}

export const agyProvider: Provider = {
  name: "agy",
  capabilities: {
    json: true,
    schema: true,
    edits: true,
    shell: false,
    resume: true,
  },
  bin(): string {
    return process.env.AGY_BIN || "agy";
  },
  async detect(): Promise<{ available: boolean; version?: string }> {
    const res = await spawnProcess([this.bin(), "--version"], { cwd: tmpdir(), timeoutS: 10 });
    if (res.spawnError || res.timedOut || res.code !== 0) return { available: false };
    const version = res.stdout.trim().split("\n")[0]?.trim();
    return version ? { available: true, version } : { available: true };
  },
  async run(req: RunRequest): Promise<RunResult> {
    const model = resolveModel(req);
    const emptyTokens = { input: 0, output: 0 };
    if (model.trimStart().startsWith("-")) {
      return {
        status: "failed",
        provider: this.name,
        model,
        text: "",
        tokens: emptyTokens,
        durationS: 0,
        error: "invalid model",
      };
    }

    const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
    const res = await spawnProcess([this.bin(), ...buildAgyArgs(req, model, timeoutS)], {
      cwd: req.cwd,
      timeoutS,
    });

    if (res.spawnError) {
      return {
        status: isEnoent(res.spawnError) ? "unavailable" : "failed",
        provider: this.name,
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
        provider: this.name,
        model,
        text: "",
        tokens: emptyTokens,
        durationS: res.durationS,
        error: `agy timed out after ${timeoutS}s`,
      };
    }

    let parsed: AgyOutput | null = null;
    try {
      const raw: unknown = JSON.parse(res.stdout);
      if (isPlainObject(raw)) parsed = raw as AgyOutput;
    } catch {}

    if (!parsed) {
      const errText = combineText(res.stderr, res.stdout);
      return {
        status: classifyFailure(errText, res.durationS),
        provider: this.name,
        model,
        text: "",
        tokens: emptyTokens,
        durationS: res.durationS,
        error: errText ? `agy exit ${res.code}: ${errText.slice(0, 500)}` : `agy exit ${res.code}`,
      };
    }

    const usage = isPlainObject(parsed.usage) ? parsed.usage : undefined;
    const tokens = {
      input: typeof usage?.input_tokens === "number" ? usage.input_tokens : 0,
      output: typeof usage?.output_tokens === "number" ? usage.output_tokens : 0,
    };
    const conversationId = typeof parsed.conversation_id === "string" ? parsed.conversation_id : undefined;
    const text = typeof parsed.response === "string" ? parsed.response : "";
    const errInfo = extractErrorText(parsed.error);

    if (parsed.status !== "SUCCESS" || res.code !== 0 || errInfo.hasError) {
      const errText = combineText(errInfo.message, text, res.stderr);
      const statusLabel = typeof parsed.status === "string" ? parsed.status : "error";
      const exitSuffix = res.code !== 0 ? ` (exit ${res.code})` : "";
      return {
        status: classifyFailure(errText, res.durationS),
        provider: this.name,
        model,
        text: "",
        tokens,
        durationS: res.durationS,
        ...(conversationId ? { conversationId } : {}),
        error: `agy ${statusLabel}${exitSuffix}: ${errText.slice(0, 500)}`,
      };
    }

    if (req.schema) {
      const data = parsed.structured_output ?? (typeof parsed.response === "string" ? jsonFromText(parsed.response) : null);
      if (data == null) {
        return {
          status: "failed",
          provider: this.name,
          model,
          text: "",
          tokens,
          durationS: res.durationS,
          ...(conversationId ? { conversationId } : {}),
          error: "agy SUCCESS without structured_output",
        };
      }
      return {
        status: "ok",
        provider: this.name,
        model,
        text,
        data,
        tokens,
        durationS: res.durationS,
        ...(conversationId ? { conversationId } : {}),
      };
    }

    return {
      status: "ok",
      provider: this.name,
      model,
      text,
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
    };
  },
};
