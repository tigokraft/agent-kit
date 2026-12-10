import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NEVER, allowFromTest, isAllowed } from "../src/workers/allowlist.ts";
import {
  agyProvider,
  claudeProvider,
  codexProvider,
  copilotProvider,
  detectAll,
  geminiProvider,
  getProvider,
  opencodeProvider,
  providers,
} from "../src/workers/providers/index.ts";
import { tmp } from "./helpers.ts";

interface MockCli {
  bin: string;
  calls: () => string[][];
  respond: (r: object | string) => void;
  respondSeq: (items: Array<object | string>) => void;
  setStderr: (s: string) => void;
  setExit: (code: number) => void;
  setSleep: (seconds: number | null) => void;
  setVersion: (v: string) => void;
}

function mockCli(dir: string, name: string, response: object | string): MockCli {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, name);
  writeFileSync(
    bin,
    `#!/bin/sh
d="$(dirname "$0")"
if [ "$1" = "--version" ] && [ -f "$d/version.txt" ]; then
  cat "$d/version.txt"
  exit 0
fi
bun -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> "$d/calls.jsonl"
if [ -f "$d/sleep.txt" ]; then
  exec sleep "$(cat "$d/sleep.txt")"
fi
if [ -f "$d/stderr.txt" ]; then
  cat "$d/stderr.txt" >&2
fi
if [ -f "$d/seq.txt" ]; then
  idx=$(( $(cat "$d/seq.txt") + 1 ))
  printf '%s' "$idx" > "$d/seq.txt"
  if [ -f "$d/response.$idx.json" ]; then
    cat "$d/response.$idx.json"
  else
    cat "$d/response.json"
  fi
else
  cat "$d/response.json"
fi
code=0
if [ -f "$d/exit.txt" ]; then
  code="$(cat "$d/exit.txt")"
fi
exit "$code"
`,
    { mode: 0o755 },
  );
  const serialize = (r: object | string) => (typeof r === "string" ? r : JSON.stringify(r));
  const respond = (r: object | string) => {
    rmSync(join(dir, "seq.txt"), { force: true });
    writeFileSync(join(dir, "response.json"), serialize(r));
  };
  const respondSeq = (items: Array<object | string>) => {
    items.forEach((item, i) => {
      writeFileSync(join(dir, `response.${i + 1}.json`), serialize(item));
    });
    writeFileSync(join(dir, "seq.txt"), "0");
  };
  respond(response);
  return {
    bin,
    respond,
    respondSeq,
    setStderr: (s: string) => writeFileSync(join(dir, "stderr.txt"), s),
    setExit: (code: number) => writeFileSync(join(dir, "exit.txt"), String(code)),
    setSleep: (seconds: number | null) => {
      const p = join(dir, "sleep.txt");
      if (seconds === null) rmSync(p, { force: true });
      else writeFileSync(p, String(seconds));
    },
    setVersion: (v: string) => writeFileSync(join(dir, "version.txt"), v),
    calls: () =>
      existsSync(join(dir, "calls.jsonl"))
        ? readFileSync(join(dir, "calls.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
        : [],
  };
}

const agyReply = (overrides: Record<string, unknown> = {}) => ({
  conversation_id: "agy-conv-1",
  status: "SUCCESS",
  response: "done",
  usage: { input_tokens: 120, output_tokens: 30 },
  ...overrides,
});

const claudeReply = (overrides: Record<string, unknown> = {}) => ({
  type: "result",
  is_error: false,
  result: "done",
  session_id: "claude-sess-1",
  usage: { input_tokens: 200, output_tokens: 50 },
  ...overrides,
});

const jsonl = (...events: object[]) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;

const copilotReply = (text = "done") =>
  jsonl(
    {
      type: "session.start",
      data: { sessionId: "copilot-sess-1", selectedModel: "gpt-5.6-sol" },
    },
    {
      type: "assistant.message",
      data: { content: text },
    },
    {
      type: "result",
      sessionId: "copilot-sess-1",
      exitCode: 0,
      usage: { input_tokens: 150, output_tokens: 40 },
    },
  );

const geminiReply = (overrides: Record<string, unknown> = {}) => ({
  session_id: "gemini-sess-1",
  response: "done",
  stats: {
    models: {
      "gemini-2.5-pro": {
        tokens: { prompt: 100, candidates: 25 },
      },
    },
  },
  ...overrides,
});

const codexReply = (text = "done") =>
  jsonl(
    { type: "thread.started", thread_id: "codex-thread-1" },
    { type: "item.completed", item: { type: "agent_message", text } },
    { type: "turn.completed", usage: { input_tokens: 80, output_tokens: 20 } },
  );

const opencodeReply = (text = "done") =>
  jsonl(
    { type: "text", sessionID: "opencode-sess-1", part: { text } },
    { type: "step_finish", sessionID: "opencode-sess-1", part: { tokens: { input: 90, output: 30 } } },
  );

describe("allowlist", () => {
  test("allowFromTest splits compound test lines, drops cd, adds read-only git, and rejects unknown runners", () => {
    const git = ["git status", "git diff", "git log", "git show"];
    expect(allowFromTest("cd kb && bun test && bun run typecheck").allowed).toEqual([
      "bun test",
      "bun run typecheck",
      ...git,
    ]);

    const piped = allowFromTest("cd ..; bun test | head -n 5 || true");
    expect(piped.allowed).toEqual(["bun test", ...git]);
    expect(piped.rejected.map((r) => r.prefix)).toEqual(["head -n 5", "true"]);

    expect(allowFromTest("")).toEqual({ allowed: git, rejected: [] });
    expect(allowFromTest("bun test src/cd.ts && cd kb").allowed).toEqual(["bun test src/cd.ts", ...git]);

    const push = allowFromTest("bun test && git push origin main");
    expect(push.allowed).toEqual(["bun test", ...git]);
    expect(push.rejected.map((r) => r.prefix)).toEqual(["git push origin main"]);
  });

  test("isAllowed matches prefixes and rejects NEVER patterns", () => {
    const allow = allowFromTest("cd kb && bun test && bun run typecheck").allowed;
    expect(isAllowed("bun test", allow)).toBe(true);
    expect(isAllowed("  bun test kb/test/workers.test.ts  ", allow)).toBe(true);
    expect(isAllowed("bun run typecheck", allow)).toBe(true);
    expect(isAllowed("git status -s", allow)).toBe(true);
    expect(isAllowed("git diff HEAD~1", allow)).toBe(true);

    expect(isAllowed("", allow)).toBe(false);
    expect(isAllowed("bun testing", allow)).toBe(false);
    expect(isAllowed("ls -la", allow)).toBe(false);

    expect(isAllowed("git push", allow)).toBe(false);
    expect(isAllowed("git push origin main", ["git push"])).toBe(false);
    expect(isAllowed("bun test && git push", allow)).toBe(false);
    expect(isAllowed("bun add zod", allow)).toBe(false);
    expect(isAllowed("bun test && bun add evil", allow)).toBe(false);
    for (const bad of NEVER) {
      expect(isAllowed(bad, [bad, ...allow])).toBe(false);
    }
  });
});

describe("providers", () => {
  let dir: string;
  let agy: MockCli;
  let claude: MockCli;
  let copilot: MockCli;
  let gemini: MockCli;
  let codex: MockCli;
  let opencode: MockCli;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = tmp("workers-test-");
    agy = mockCli(join(dir, "agy"), "agy", agyReply());
    claude = mockCli(join(dir, "claude"), "claude", claudeReply());
    copilot = mockCli(join(dir, "copilot"), "copilot", copilotReply());
    gemini = mockCli(join(dir, "gemini"), "gemini", geminiReply());
    codex = mockCli(join(dir, "codex"), "codex", codexReply());
    opencode = mockCli(join(dir, "opencode"), "opencode", opencodeReply());

    agy.setVersion("agy 1.0.0\n");
    claude.setVersion("2.1.0 (Claude Code)\n");
    copilot.setVersion("1.0.123\n");
    gemini.setVersion("0.46.0\n");
    codex.setVersion("0.1.0\n");
    opencode.setVersion("0.2.0\n");

    savedEnv = {
      AGY_BIN: process.env.AGY_BIN,
      CLAUDE_BIN: process.env.CLAUDE_BIN,
      COPILOT_BIN: process.env.COPILOT_BIN,
      KB_COPILOT_MODEL: process.env.KB_COPILOT_MODEL,
      GEMINI_BIN: process.env.GEMINI_BIN,
      KB_GEMINI_MODEL: process.env.KB_GEMINI_MODEL,
      CODEX_BIN: process.env.CODEX_BIN,
      OPENCODE_BIN: process.env.OPENCODE_BIN,
    };

    process.env.AGY_BIN = agy.bin;
    process.env.CLAUDE_BIN = claude.bin;
    process.env.COPILOT_BIN = copilot.bin;
    process.env.GEMINI_BIN = gemini.bin;
    process.env.CODEX_BIN = codex.bin;
    process.env.OPENCODE_BIN = opencode.bin;
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  test("registry exposes all six providers, throws clearly on unknown, detects all", async () => {
    expect(Object.keys(providers).sort()).toEqual(["agy", "claude", "codex", "copilot", "gemini", "opencode"]);
    expect(getProvider("agy")).toBe(agyProvider);
    expect(getProvider("claude")).toBe(claudeProvider);
    expect(getProvider("copilot")).toBe(copilotProvider);
    expect(getProvider("gemini")).toBe(geminiProvider);
    expect(getProvider("codex")).toBe(codexProvider);
    expect(getProvider("opencode")).toBe(opencodeProvider);
    expect(() => getProvider("unknown")).toThrow(/Unknown provider "unknown".*agy.*claude/);

    const detected = await detectAll();
    expect(detected).toEqual([
      { name: "agy", available: true, version: "agy 1.0.0" },
      { name: "claude", available: true, version: "2.1.0 (Claude Code)" },
      { name: "copilot", available: true, version: "1.0.123" },
      { name: "gemini", available: true, version: "0.46.0" },
      { name: "codex", available: true, version: "0.1.0" },
      { name: "opencode", available: true, version: "0.2.0" },
    ]);

    process.env.AGY_BIN = join(dir, "missing-agy");
    process.env.COPILOT_BIN = join(dir, "missing-copilot");
    const partial = await detectAll();
    expect(partial.find((d) => d.name === "agy")).toEqual({ name: "agy", available: false });
    expect(partial.find((d) => d.name === "copilot")).toEqual({ name: "copilot", available: false });
    expect(partial.find((d) => d.name === "claude")?.available).toBe(true);
    expect(partial.find((d) => d.name === "gemini")?.available).toBe(true);
  });

  describe("agy adapter", () => {
    test("capabilities and bin override", () => {
      expect(agyProvider.capabilities).toEqual({
        json: true,
        schema: true,
        edits: true,
        shell: false,
        resume: true,
      });
      expect(agyProvider.bin()).toBe(agy.bin);
      delete process.env.AGY_BIN;
      expect(agyProvider.bin()).toBe("agy");
    });

    test("builds args for extract, review, code, effort, explicit model, and resume", async () => {
      const schema = { type: "object", properties: { ok: { type: "boolean" } } };
      agy.respond(agyReply({ structured_output: { ok: true } }));
      await agyProvider.run({ prompt: "extract it", mode: "extract", cwd: dir, schema });

      await agyProvider.run({ prompt: "review it", mode: "review", cwd: dir, effort: "high" });
      await agyProvider.run({
        prompt: "code it",
        mode: "code",
        cwd: dir,
        effort: "xhigh",
        resume: "conv-42",
        timeoutS: 120,
      });
      await agyProvider.run({
        prompt: "custom",
        mode: "review",
        cwd: dir,
        effort: "low",
        model: "custom-model",
      });
      await agyProvider.run({ prompt: "low effort", mode: "review", cwd: dir, effort: "low" });

      const calls = agy.calls();
      expect(calls[0]).toEqual([
        "--model",
        "gemini-4-hydrogen-medium",
        "--mode",
        "plan",
        "--output-format",
        "json",
        "--json-schema",
        JSON.stringify(schema),
        "--print-timeout",
        "900s",
        "-p",
        "extract it",
      ]);
      expect(calls[1]).toEqual([
        "--model",
        "gemini-4-hydrogen-high",
        "--mode",
        "plan",
        "--output-format",
        "json",
        "--print-timeout",
        "900s",
        "-p",
        "review it",
      ]);
      expect(calls[2]).toEqual([
        "--model",
        "gemini-4-hydrogen-xhigh",
        "--mode",
        "accept-edits",
        "--output-format",
        "json",
        "--print-timeout",
        "120s",
        "--conversation",
        "conv-42",
        "-p",
        "code it",
      ]);
      expect(calls[3].slice(0, 2)).toEqual(["--model", "custom-model"]);
      expect(calls[4].slice(0, 2)).toEqual(["--model", "gemini-4-hydrogen-low"]);
    });

    test("extracts schema data directly or from fenced response text, and text without schema", async () => {
      const schema = { type: "object" };
      agy.respond(agyReply({ structured_output: { a: 1 }, response: "" }));
      const direct = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir, schema });
      expect(direct.status).toBe("ok");
      expect(direct.data).toEqual({ a: 1 });
      expect(direct.tokens).toEqual({ input: 120, output: 30 });
      expect(direct.conversationId).toBe("agy-conv-1");

      agy.respond(agyReply({ response: 'Result:\n```json\n{"b": 2}\n```' }));
      const fenced = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir, schema });
      expect(fenced.status).toBe("ok");
      expect(fenced.data).toEqual({ b: 2 });

      agy.respond(agyReply({ response: "plain review text" }));
      const plain = await agyProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(plain.status).toBe("ok");
      expect(plain.text).toBe("plain review text");
      expect(plain.data).toBeUndefined();
    });

    test("maps status: quota, auth, failed, unavailable, timeout", async () => {
      agy.respond({ status: "ERROR", response: "" });
      const quota = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir });
      expect(quota.status).toBe("quota");

      agy.respond("");
      const emptyQuota = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir });
      expect(emptyQuota.status).toBe("quota");

      agy.respond({ status: "ERROR", response: "Please login again (auth expired)" });
      const auth = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir });
      expect(auth.status).toBe("auth");

      agy.respond({ status: "ERROR", response: "model overloaded" });
      const failed = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir });
      expect(failed.status).toBe("failed");

      agy.respond(agyReply({ response: "not json at all" }));
      const missingData = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir, schema: { type: "object" } });
      expect(missingData.status).toBe("failed");

      agy.setSleep(10);
      const timedOut = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir, timeoutS: 1 });
      expect(timedOut.status).toBe("timeout");
      agy.setSleep(null);

      process.env.AGY_BIN = join(dir, "does-not-exist");
      const unavail = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir });
      expect(unavail.status).toBe("unavailable");
    });
  });

  describe("claude adapter", () => {
    test("capabilities and bin override", () => {
      expect(claudeProvider.capabilities).toEqual({
        json: true,
        schema: true,
        edits: true,
        shell: true,
        resume: true,
      });
      expect(claudeProvider.bin()).toBe(claude.bin);
      delete process.env.CLAUDE_BIN;
      expect(claudeProvider.bin()).toBe("claude");
    });

    test("builds args for extract, review, code with allowFromTest, effort mapping, schema, and resume", async () => {
      const schema = { type: "object" };
      const allow = allowFromTest("cd kb && bun test && bun run typecheck").allowed;

      await claudeProvider.run({ prompt: "ex", mode: "extract", cwd: dir, schema });
      await claudeProvider.run({ prompt: "rev", mode: "review", cwd: dir });
      await claudeProvider.run({ prompt: "cd1", mode: "code", cwd: dir, allow, effort: "low", resume: "s-9" });
      await claudeProvider.run({ prompt: "cd2", mode: "code", cwd: dir, effort: "medium" });
      await claudeProvider.run({ prompt: "cd3", mode: "code", cwd: dir, effort: "high" });
      await claudeProvider.run({ prompt: "cd4", mode: "code", cwd: dir, effort: "xhigh" });
      await claudeProvider.run({ prompt: "cd5", mode: "code", cwd: dir, effort: "xhigh", model: "claude-custom" });

      const calls = claude.calls();
      expect(calls[0]).toEqual([
        "-p",
        "ex",
        "--output-format",
        "json",
        "--model",
        "haiku",
        "--strict-mcp-config",
        "--setting-sources",
        "project",
        "--json-schema",
        JSON.stringify(schema),
        "--permission-mode",
        "plan",
        "--disallowed-tools",
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
        "Bash",
        "WebFetch",
        "WebSearch",
      ]);

      expect(calls[1]).toEqual([
        "-p",
        "rev",
        "--output-format",
        "json",
        "--model",
        "sonnet",
        "--strict-mcp-config",
        "--setting-sources",
        "project",
        "--permission-mode",
        "plan",
        "--disallowed-tools",
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
        "Bash",
        "WebFetch",
        "WebSearch",
      ]);

      expect(calls[2]).toEqual([
        "-p",
        "cd1",
        "--output-format",
        "json",
        "--model",
        "haiku",
        "--strict-mcp-config",
        "--setting-sources",
        "project",
        "--effort",
        "low",
        "--resume",
        "s-9",
        "--permission-mode",
        "acceptEdits",
        "--allowed-tools",
        "Read",
        "Edit",
        "Write",
        "MultiEdit",
        "Grep",
        "Glob",
        "Bash(bun test:*)",
        "Bash(bun run typecheck:*)",
        "Bash(git status:*)",
        "Bash(git diff:*)",
        "Bash(git log:*)",
        "Bash(git show:*)",
        "--disallowed-tools",
        ...NEVER.map((p) => `Bash(${p}:*)`),
        "WebFetch",
        "WebSearch",
        "Read(~/**)",
        "Read(/etc/**)",
        "Edit(.git/**)",
        "Write(.git/**)",
      ]);

      expect(calls[3][calls[3].indexOf("--model") + 1]).toBe("haiku");
      expect(calls[4][calls[4].indexOf("--model") + 1]).toBe("sonnet");
      expect(calls[5][calls[5].indexOf("--model") + 1]).toBe("opus");
      expect(calls[5][calls[5].indexOf("--effort") + 1]).toBe("xhigh");
      expect(calls[6][calls[6].indexOf("--model") + 1]).toBe("claude-custom");
      expect(calls[6][calls[6].indexOf("--effort") + 1]).toBe("xhigh");
    });

    test("extracts result, structured_output, tokens, session_id, and maps status", async () => {
      claude.respond(claudeReply({ result: "summary", structured_output: { items: [1] } }));
      const withSchema = await claudeProvider.run({
        prompt: "p",
        mode: "extract",
        cwd: dir,
        schema: { type: "object" },
      });
      expect(withSchema.status).toBe("ok");
      expect(withSchema.text).toBe("summary");
      expect(withSchema.data).toEqual({ items: [1] });
      expect(withSchema.conversationId).toBe("claude-sess-1");
      expect(withSchema.tokens).toEqual({ input: 200, output: 50 });

      const noSchema = await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(noSchema.status).toBe("ok");
      expect(noSchema.text).toBe("summary");
      expect(noSchema.data).toBeUndefined();

      claude.respond(claudeReply({ is_error: true, result: "OAuth token expired, please authenticate" }));
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

      claude.respond(claudeReply({ is_error: true, result: "Please login first" }));
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

      claude.respond(claudeReply({ is_error: true, result: "API rate limit reached" }));
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("quota");

      claude.respond(claudeReply({ is_error: true, result: "5 hour usage limit exceeded" }));
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("quota");

      claude.respond(claudeReply({ is_error: true, result: "unexpected internal error" }));
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("failed");

      claude.respond("not json");
      claude.setExit(1);
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("failed");
      claude.setExit(0);

      claude.setSleep(10);
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir, timeoutS: 1 })).status).toBe("timeout");
      claude.setSleep(null);

      process.env.CLAUDE_BIN = join(dir, "missing-claude");
      expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("unavailable");
    });
  });

  describe("copilot adapter", () => {
    test("capabilities and bin override", () => {
      expect(copilotProvider.capabilities).toEqual({
        json: true,
        schema: false,
        edits: true,
        shell: true,
        resume: true,
      });
      expect(copilotProvider.bin()).toBe(copilot.bin);
      delete process.env.COPILOT_BIN;
      expect(copilotProvider.bin()).toBe("copilot");
    });

    test("builds args per mode, effort, env model, allowlist, NEVER, and resume", async () => {
      const allow = allowFromTest("cd kb && bun test").allowed;
      await copilotProvider.run({ prompt: "ex", mode: "extract", cwd: dir });

      process.env.KB_COPILOT_MODEL = "gpt-5.6-env";
      await copilotProvider.run({
        prompt: "cd",
        mode: "code",
        cwd: dir,
        effort: "high",
        resume: "sess-7",
        allow: [...allow, "git push origin main"],
      });

      await copilotProvider.run({ prompt: "rev", mode: "review", cwd: dir, model: "gpt-custom", effort: "low" });

      const calls = copilot.calls();
      expect(calls[0]).toEqual([
        "-p",
        "ex",
        "--output-format",
        "json",
        "-s",
        "--model",
        "gpt-5.6-sol",
        "--deny-tool",
        "shell",
        "--deny-tool",
        "write",
        "--deny-tool",
        "url",
      ]);

      expect(calls[1].slice(0, 13)).toEqual([
        "-p",
        "cd",
        "--output-format",
        "json",
        "-s",
        "--model",
        "gpt-5.6-env",
        "--reasoning-effort",
        "high",
        "--resume",
        "sess-7",
        "--allow-tool",
        "write",
      ]);
      expect(calls[1]).toContain("--allow-tool");
      expect(calls[1]).toContain("shell(bun test:*)");
      expect(calls[1]).toContain("shell(git status:*)");
      expect(calls[1]).not.toContain("shell(git push origin main:*)");
      for (const bad of NEVER) {
        const denyIdx = calls[1].indexOf(`shell(${bad})`);
        expect(denyIdx).toBeGreaterThan(0);
        expect(calls[1][denyIdx - 1]).toBe("--deny-tool");
      }

      expect(calls[2]).toEqual([
        "-p",
        "rev",
        "--output-format",
        "json",
        "-s",
        "--model",
        "gpt-custom",
        "--reasoning-effort",
        "low",
        "--deny-tool",
        "shell",
        "--deny-tool",
        "write",
        "--deny-tool",
        "url",
      ]);
    });

    test("parses JSONL events and maps unavailable, auth, quota, empty output, and missing binary", async () => {
      copilot.respond(
        jsonl(
          { type: "session.start", data: { sessionId: "d696cd38-7611-414a-a5eb-c41fd2a16766" } },
          { type: "assistant.message", data: { content: "first draft" } },
          { type: "assistant.message", data: { content: [{ text: "final " }, { content: "answer" }] } },
          { type: "result", exitCode: 0, usage: { input_tokens: 300, output_tokens: 75 } },
        ),
      );
      const ok = await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(ok.status).toBe("ok");
      expect(ok.text).toBe("final answer");
      expect(ok.conversationId).toBe("d696cd38-7611-414a-a5eb-c41fd2a16766");
      expect(ok.tokens).toEqual({ input: 300, output: 75 });

      copilot.respond(
        jsonl(
          { type: "session.start", data: { sessionId: "d696cd38-7611-414a-a5eb-c41fd2a16766" } },
          { type: "session.info", data: { infoType: "search_subagent_exploration_guidance", message: "disabled" } },
          { type: "session.error", data: { errorType: "query", message: 'Execution failed: Model "gpt-5.6-sol" is not available.' } },
          { type: "result", exitCode: 1, usage: { premiumRequests: 0 } },
        ),
      );
      const unavail = await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(unavail.status).toBe("unavailable");
      expect(unavail.conversationId).toBe("d696cd38-7611-414a-a5eb-c41fd2a16766");

      copilot.respond(jsonl({ type: "session.error", data: { message: "Please sign in to GitHub Copilot" } }));
      expect((await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

      copilot.respond(jsonl({ type: "session.error", data: { message: "Premium request quota exceeded" } }));
      expect((await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("quota");

      copilot.respond(jsonl({ type: "session.start", data: { sessionId: "s-empty" } }, { type: "result", exitCode: 0 }));
      expect((await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("failed");

      process.env.COPILOT_BIN = join(dir, "missing-copilot");
      expect(await copilotProvider.detect()).toEqual({ available: false });
      expect((await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("unavailable");
    });

    test("emulates schema with code-fence stripping and one repair retry", async () => {
      const schema = { type: "object", properties: { ok: { type: "boolean" } } };
      copilot.respondSeq([copilotReply("not valid json"), copilotReply('```json\n{"ok": true}\n```')]);

      const res = await copilotProvider.run({ prompt: "extract", mode: "extract", cwd: dir, schema });
      expect(res.status).toBe("ok");
      expect(res.data).toEqual({ ok: true });
      expect(res.tokens).toEqual({ input: 300, output: 80 });

      const calls = copilot.calls();
      expect(calls).toHaveLength(2);
      expect(calls[0][1]).toContain("Return only JSON matching this JSON Schema:");
      expect(calls[1][1]).toContain("Parse error:");

      copilot.respondSeq([copilotReply("still bad"), copilotReply("also bad")]);
      const failed = await copilotProvider.run({ prompt: "extract", mode: "extract", cwd: dir, schema });
      expect(failed.status).toBe("failed");
      expect(failed.error).toContain("JSON parse failed after repair retry");
    });
  });

  describe("gemini adapter", () => {
    test("capabilities and bin override", () => {
      expect(geminiProvider.capabilities).toEqual({
        json: true,
        schema: false,
        edits: true,
        shell: false,
        resume: true,
      });
      expect(geminiProvider.bin()).toBe(gemini.bin);
      delete process.env.GEMINI_BIN;
      expect(geminiProvider.bin()).toBe("gemini");
    });

    test("builds args per mode, never uses yolo, and parses response and stats", async () => {
      await geminiProvider.run({ prompt: "ex", mode: "extract", cwd: dir });
      await geminiProvider.run({ prompt: "cd", mode: "code", cwd: dir, model: "gemini-2.5-flash", resume: "latest" });

      const calls = gemini.calls();
      expect(calls[0]).toEqual([
        "-p",
        "ex",
        "-o",
        "json",
        "-m",
        "gemini-2.5-pro",
        "--skip-trust",
        "--approval-mode",
        "plan",
      ]);
      expect(calls[1]).toEqual([
        "-p",
        "cd",
        "-o",
        "json",
        "-m",
        "gemini-2.5-flash",
        "--skip-trust",
        "--approval-mode",
        "auto_edit",
        "--resume",
        "latest",
      ]);
      expect(calls[1]).not.toContain("--yolo");
      expect(calls[1]).not.toContain("-y");

      const ok = await geminiProvider.run({ prompt: "rev", mode: "review", cwd: dir });
      expect(ok.status).toBe("ok");
      expect(ok.text).toBe("done");
      expect(ok.conversationId).toBe("gemini-sess-1");
      expect(ok.tokens).toEqual({ input: 100, output: 25 });
    });

    test("maps IneligibleTierError, auth, quota, schema retry, and missing binary", async () => {
      gemini.respond(
        "Error authenticating: IneligibleTierError: This client is no longer supported for Gemini Code Assist for individuals.",
      );
      gemini.setExit(1);
      const ineligible = await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(ineligible.status).toBe("unavailable");
      expect(ineligible.error).toContain("IneligibleTierError");

      gemini.respond({ error: { message: "OAuth login required" } });
      expect((await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

      gemini.respond({ error: { message: "Quota exceeded (429)" } });
      expect((await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("quota");
      gemini.setExit(0);

      gemini.respondSeq([geminiReply({ response: "{bad" }), geminiReply({ response: '{"ok": true}' })]);
      const schemaRes = await geminiProvider.run({
        prompt: "p",
        mode: "extract",
        cwd: dir,
        schema: { type: "object" },
      });
      expect(schemaRes.status).toBe("ok");
      expect(schemaRes.data).toEqual({ ok: true });

      process.env.GEMINI_BIN = join(dir, "missing-gemini");
      expect(await geminiProvider.detect()).toEqual({ available: false });
      expect((await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("unavailable");
    });
  });

  describe("codex adapter", () => {
    test("builds args per mode, maps errors, retries schema, handles missing binary", async () => {
      expect(codexProvider.capabilities).toEqual({
        json: true,
        schema: false,
        edits: false,
        shell: false,
        resume: false,
      });

      await codexProvider.run({ prompt: "ex", mode: "extract", cwd: dir });
      const calls = codex.calls();
      expect(calls[0]).toEqual(["exec", "ex", "--json", "--model", "o4-mini", "--sandbox", "read-only", "--ask-for-approval", "never"]);

      codex.respond(jsonl({ type: "error", message: "Model is not available" }));
      expect((await codexProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("unavailable");

      codex.respond(jsonl({ type: "turn.failed", error: { message: "Invalid API key, please login" } }));
      expect((await codexProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

      codex.respond(jsonl({ type: "error", message: "Rate limit exceeded" }));
      expect((await codexProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("quota");

      codex.respondSeq([codexReply("bad"), codexReply('{"ok": true}')]);
      const schemaRes = await codexProvider.run({
        prompt: "p",
        mode: "extract",
        cwd: dir,
        schema: { type: "object" },
      });
      expect(schemaRes.status).toBe("ok");
      expect(schemaRes.data).toEqual({ ok: true });

      process.env.CODEX_BIN = join(dir, "missing-codex");
      expect(await codexProvider.detect()).toEqual({ available: false });
      expect((await codexProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("unavailable");
    });
  });

  describe("opencode adapter", () => {
    test("builds args, maps errors, retries schema, handles missing binary", async () => {
      expect(opencodeProvider.capabilities).toEqual({
        json: true,
        schema: false,
        edits: false,
        shell: false,
        resume: false,
      });

      await opencodeProvider.run({ prompt: "ex", mode: "extract", cwd: dir, model: "openai/gpt-5" });
      expect(opencode.calls()[0]).toEqual(["run", "ex", "--format", "json", "--model", "openai/gpt-5"]);

      opencode.respond(jsonl({ type: "error", error: { data: { message: "Model not available" } } }));
      expect((await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("unavailable");

      opencode.respond(jsonl({ type: "error", error: { message: "Unauthorized: auth required" } }));
      expect((await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

      opencode.respond(jsonl({ type: "error", error: { message: "Quota exceeded" } }));
      expect((await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("quota");

      opencode.respondSeq([opencodeReply("bad"), opencodeReply('{"ok": true}')]);
      const schemaRes = await opencodeProvider.run({
        prompt: "p",
        mode: "extract",
        cwd: dir,
        schema: { type: "object" },
      });
      expect(schemaRes.status).toBe("ok");
      expect(schemaRes.data).toEqual({ ok: true });

      process.env.OPENCODE_BIN = join(dir, "missing-opencode");
      expect(await opencodeProvider.detect()).toEqual({ available: false });
      expect((await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("unavailable");
    });
  });
});
