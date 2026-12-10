import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NEVER, allowFromTest, isAllowed } from "../src/workers/allowlist.ts";
import { agyProvider } from "../src/workers/providers/agy.ts";
import { claudeProvider } from "../src/workers/providers/claude.ts";
import { detectAll, getProvider, providers } from "../src/workers/providers/index.ts";
import { tmp } from "./helpers.ts";

interface MockCli {
  bin: string;
  calls: () => string[][];
  respond: (r: object | string) => void;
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
cat "$d/response.json"
code=0
if [ -f "$d/exit.txt" ]; then
  code="$(cat "$d/exit.txt")"
fi
exit "$code"
`,
    { mode: 0o755 },
  );
  const respond = (r: object | string) =>
    writeFileSync(join(dir, "response.json"), typeof r === "string" ? r : JSON.stringify(r));
  respond(response);
  return {
    bin,
    respond,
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

describe("allowlist", () => {
  test("allowFromTest splits compound test lines, drops cd, and adds read-only git", () => {
    expect(allowFromTest("cd kb && bun test && bun run typecheck")).toEqual([
      "bun test",
      "bun run typecheck",
      "git status",
      "git diff",
      "git log",
      "git show",
    ]);

    expect(allowFromTest("cd ..; bun test | head -n 5 || true")).toEqual([
      "bun test",
      "head -n 5",
      "true",
      "git status",
      "git diff",
      "git log",
      "git show",
    ]);

    expect(allowFromTest("")).toEqual(["git status", "git diff", "git log", "git show"]);
    expect(allowFromTest("bun test src/cd.ts && cd kb")).toEqual([
      "bun test src/cd.ts",
      "git status",
      "git diff",
      "git log",
      "git show",
    ]);
    expect(allowFromTest("bun test && git push origin main")).toEqual([
      "bun test",
      "git status",
      "git diff",
      "git log",
      "git show",
    ]);
  });

  test("isAllowed matches prefixes and rejects NEVER patterns", () => {
    const allow = allowFromTest("cd kb && bun test && bun run typecheck");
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
  let savedAgy: string | undefined;
  let savedClaude: string | undefined;

  beforeEach(() => {
    dir = tmp("workers-test-");
    agy = mockCli(join(dir, "agy"), "agy", agyReply());
    claude = mockCli(join(dir, "claude"), "claude", claudeReply());
    agy.setVersion("agy 1.0.0\n");
    claude.setVersion("2.1.0 (Claude Code)\n");
    savedAgy = process.env.AGY_BIN;
    savedClaude = process.env.CLAUDE_BIN;
    process.env.AGY_BIN = agy.bin;
    process.env.CLAUDE_BIN = claude.bin;
  });

  afterEach(() => {
    if (savedAgy === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = savedAgy;
    if (savedClaude === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = savedClaude;
  });

  test("registry exposes agy and claude, throws clearly on unknown, detects all", async () => {
    expect(Object.keys(providers).sort()).toEqual(["agy", "claude"]);
    expect(getProvider("agy")).toBe(agyProvider);
    expect(getProvider("claude")).toBe(claudeProvider);
    expect(() => getProvider("unknown")).toThrow(/Unknown provider "unknown".*agy.*claude/);

    const detected = await detectAll();
    expect(detected).toEqual([
      { name: "agy", available: true, version: "agy 1.0.0" },
      { name: "claude", available: true, version: "2.1.0 (Claude Code)" },
    ]);

    process.env.AGY_BIN = join(dir, "missing-agy");
    const partial = await detectAll();
    expect(partial.find((d) => d.name === "agy")).toEqual({ name: "agy", available: false });
    expect(partial.find((d) => d.name === "claude")?.available).toBe(true);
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
      const allow = allowFromTest("cd kb && bun test && bun run typecheck");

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
      ]);

      expect(calls[1]).toEqual([
        "-p",
        "rev",
        "--output-format",
        "json",
        "--model",
        "sonnet",
        "--permission-mode",
        "plan",
        "--disallowed-tools",
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
        "Bash",
      ]);

      expect(calls[2]).toEqual([
        "-p",
        "cd1",
        "--output-format",
        "json",
        "--model",
        "haiku",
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
});
