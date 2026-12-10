import { tmpdir } from "node:os";
import { jsonFromText } from "../../agy.ts";
import { NEVER } from "../allowlist.ts";
import type { Effort, Provider, RunRequest, RunResult, RunStatus } from "../types.ts";
import { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess } from "./spawn.ts";

const EFFORT_MODEL: Record<Effort, string> = {
  low: "haiku",
  medium: "haiku",
  high: "sonnet",
  xhigh: "opus",
};

interface ClaudeOutput {
  type?: unknown;
  is_error?: unknown;
  result?: unknown;
  session_id?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
  terminal_reason?: unknown;
  structured_output?: unknown;
}

function resolveModel(req: RunRequest): string {
  if (req.model) return req.model;
  if (req.effort) return EFFORT_MODEL[req.effort];
  return req.mode === "extract" ? "haiku" : "sonnet";
}

export function buildClaudeArgs(req: RunRequest, model: string): string[] {
  const args = ["-p", req.prompt, "--output-format", "json", "--model", model];
  if (req.effort) args.push("--effort", req.effort);
  if (req.schema) args.push("--json-schema", JSON.stringify(req.schema));
  if (req.resume) args.push("--resume", req.resume);

  if (req.mode === "code") {
    const allowBash = (req.allow ?? [])
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && !NEVER.some((bad) => p.includes(bad)))
      .map((p) => `Bash(${p}:*)`);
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
      ...NEVER.map((p) => `Bash(${p}:*)`),
    );
  } else {
    args.push(
      "--permission-mode",
      "plan",
      "--disallowed-tools",
      "Edit",
      "Write",
      "MultiEdit",
      "NotebookEdit",
      "Bash",
    );
  }

  return args;
}

function classifyFailure(msg: string): RunStatus {
  if (/authenticate|oauth|login/i.test(msg)) return "auth";
  if (/rate limit|quota|usage limit/i.test(msg)) return "quota";
  return "failed";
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
    const timeoutS = req.timeoutS ?? DEFAULT_TIMEOUT_S;
    const res = await spawnProcess([this.bin(), ...buildClaudeArgs(req, model)], {
      cwd: req.cwd,
      timeoutS,
    });
    const emptyTokens = { input: 0, output: 0 };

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
        error: `claude timed out after ${timeoutS}s`,
      };
    }

    let parsed: ClaudeOutput | null = null;
    try {
      const raw: unknown = JSON.parse(res.stdout);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as ClaudeOutput;
    } catch {}

    if (!parsed) {
      const errText = (res.stderr || res.stdout).trim();
      return {
        status: classifyFailure(errText),
        provider: this.name,
        model,
        text: "",
        tokens: emptyTokens,
        durationS: res.durationS,
        error: errText ? `claude exit ${res.code}: ${errText.slice(0, 500)}` : `claude exit ${res.code}`,
      };
    }

    const tokens = {
      input: typeof parsed.usage?.input_tokens === "number" ? parsed.usage.input_tokens : 0,
      output: typeof parsed.usage?.output_tokens === "number" ? parsed.usage.output_tokens : 0,
    };
    const conversationId = typeof parsed.session_id === "string" ? parsed.session_id : undefined;
    const text = typeof parsed.result === "string" ? parsed.result : "";

    if (parsed.is_error === false) {
      const data = req.schema ? (parsed.structured_output ?? jsonFromText(parsed.result) ?? undefined) : undefined;
      return {
        status: "ok",
        provider: this.name,
        model,
        text,
        ...(req.schema ? { data } : {}),
        tokens,
        durationS: res.durationS,
        ...(conversationId ? { conversationId } : {}),
      };
    }

    const errText = text.trim() || res.stderr.trim();
    return {
      status: classifyFailure(errText),
      provider: this.name,
      model,
      text: "",
      tokens,
      durationS: res.durationS,
      ...(conversationId ? { conversationId } : {}),
      error: errText.slice(0, 500) || `claude error (exit ${res.code})`,
    };
  },
};
