import { tmpdir } from "node:os";
import { jsonFromText } from "../../agy.ts";
import { denyPrefixes, sanitizeAllow } from "../allowlist.ts";
import type { Effort, Provider, RunRequest, RunResult } from "../types.ts";
import { classifyStatus } from "./shared.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

const EFFORT_MODEL: Record<Effort, string> = {
  low: "haiku",
  medium: "haiku",
  high: "claude-sonnet-5-6",
  xhigh: "claude-opus-5-6",
};

const CLAUDE_CODE_DENY_TOOLS = [
  "WebFetch",
  "WebSearch",
  "Read(~/**)",
  "Read(/etc/**)",
  "Edit(.git/**)",
  "Write(.git/**)",
];

const CLAUDE_READONLY_DENY_TOOLS = [
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "WebFetch",
  "WebSearch",
];

interface ClaudeOutput {
  type?: unknown;
  is_error?: unknown;
  result?: unknown;
  error?: unknown;
  session_id?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
  terminal_reason?: unknown;
  structured_output?: unknown;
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
  if (req.model) return req.model;
  if (req.effort) return EFFORT_MODEL[req.effort];
  return req.mode === "extract" ? "haiku" : "claude-sonnet-5-6";
}

function buildClaudeArgsWithAllow(req: RunRequest, model: string, allowed: string[]): string[] {
  // verify flag: --strict-mcp-config and --setting-sources project prevent user-level allow rules and MCP servers from merging in.
  const args = [
    "-p",
    req.prompt,
    "--output-format",
    "json",
    "--model",
    model,
    "--strict-mcp-config",
    "--setting-sources",
    "project",
  ];
  if (req.effort) args.push("--effort", req.effort);
  if (req.schema) args.push("--json-schema", JSON.stringify(req.schema));
  if (req.resume) args.push("--resume", req.resume);

  if (req.mode === "code") {
    const allowBash = allowed.map((p) => `Bash(${p}:*)`);
    args.push(
      "--permission-mode",
      "acceptEdits",
      "--allowed-tools",
      "Read",
      "Edit",
      "Write",
      "MultiEdit",
      "Grep",
      "Glob",
      ...allowBash,
      "--disallowed-tools",
      ...denyPrefixes().map((p) => `Bash(${p}:*)`),
      ...CLAUDE_CODE_DENY_TOOLS,
    );
  } else {
    args.push("--permission-mode", "plan", "--disallowed-tools", ...CLAUDE_READONLY_DENY_TOOLS);
  }

  return args;
}

export function buildClaudeArgs(req: RunRequest, model: string): string[] {
  const allowed = req.mode === "code" ? sanitizeAllow(req.allow ?? []).allowed : [];
  return buildClaudeArgsWithAllow(req, model, allowed);
}

function classifyClaudeError(msg: string) {
  return classifyStatus(msg, {
    quota: /rate limit|quota|usage limit|premium|429|resource_exhausted/i,
  });
}

export const claudeProvider: Provider = {
  name: "claude",
  capabilities: {
    json: true,
    schema: true,
    edits: true,
    shell: true,
    resume: true,
  },
  bin(): string {
    return process.env.CLAUDE_BIN || "claude";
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

    const allowInfo = req.mode === "code" ? sanitizeAllow(req.allow ?? []) : { allowed: [], rejected: [] };
    const rejectedNote = formatRejectedAllow(allowInfo.rejected);
    const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
    const res = await spawnProcess([this.bin(), ...buildClaudeArgsWithAllow(req, model, allowInfo.allowed)], {
      cwd: req.cwd,
      timeoutS,
    });

    if (res.spawnError) {
      return attachNote(
        {
          status: isEnoent(res.spawnError) ? "unavailable" : "failed",
          provider: this.name,
          model,
          text: "",
          tokens: emptyTokens,
          durationS: res.durationS,
          error: res.spawnError.message,
        },
        rejectedNote,
      );
    }

    if (res.timedOut) {
      return attachNote(
        {
          status: "timeout",
          provider: this.name,
          model,
          text: "",
          tokens: emptyTokens,
          durationS: res.durationS,
          error: `claude timed out after ${timeoutS}s`,
        },
        rejectedNote,
      );
    }

    let parsed: ClaudeOutput | null = null;
    try {
      const raw: unknown = JSON.parse(res.stdout);
      if (isPlainObject(raw)) parsed = raw as ClaudeOutput;
    } catch {}

    if (!parsed) {
      const errText = combineText(res.stderr, res.stdout);
      return attachNote(
        {
          status: classifyClaudeError(errText),
          provider: this.name,
          model,
          text: "",
          tokens: emptyTokens,
          durationS: res.durationS,
          error: errText ? `claude exit ${res.code}: ${errText.slice(0, 500)}` : `claude exit ${res.code}`,
        },
        rejectedNote,
      );
    }

    const usage = isPlainObject(parsed.usage) ? parsed.usage : undefined;
    const tokens = {
      input: typeof usage?.input_tokens === "number" ? usage.input_tokens : 0,
      output: typeof usage?.output_tokens === "number" ? usage.output_tokens : 0,
    };
    const conversationId = typeof parsed.session_id === "string" ? parsed.session_id : undefined;
    const text = typeof parsed.result === "string" ? parsed.result : "";
    const errInfo = extractErrorText(parsed.error);

    if (res.code !== 0 || parsed.is_error !== false || parsed.type === "error" || errInfo.hasError) {
      const classifyText = combineText(errInfo.message, text, res.stderr, res.stdout);
      const summaryErr = combineText(errInfo.message, text, res.stderr) || combineText(res.stderr, res.stdout);
      return attachNote(
        {
          status: classifyClaudeError(classifyText),
          provider: this.name,
          model,
          text: "",
          tokens,
          durationS: res.durationS,
          ...(conversationId ? { conversationId } : {}),
          error: summaryErr.slice(0, 500) || `claude error (exit ${res.code})`,
        },
        rejectedNote,
      );
    }

    if (req.schema) {
      const data = parsed.structured_output ?? (typeof parsed.result === "string" ? jsonFromText(parsed.result) : null);
      if (data == null) {
        return attachNote(
          {
            status: "failed",
            provider: this.name,
            model,
            text: "",
            tokens,
            durationS: res.durationS,
            ...(conversationId ? { conversationId } : {}),
            error: "claude succeeded without structured_output",
          },
          rejectedNote,
        );
      }
      return attachNote(
        {
          status: "ok",
          provider: this.name,
          model,
          text,
          data,
          tokens,
          durationS: res.durationS,
          ...(conversationId ? { conversationId } : {}),
        },
        rejectedNote,
      );
    }

    return attachNote(
      {
        status: "ok",
        provider: this.name,
        model,
        text,
        tokens,
        durationS: res.durationS,
        ...(conversationId ? { conversationId } : {}),
      },
      rejectedNote,
    );
  },
};
