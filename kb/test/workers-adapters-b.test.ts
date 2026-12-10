import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCodexArgs, codexProvider } from "../src/workers/providers/codex.ts";
import { buildOpencodeArgs, opencodeProvider } from "../src/workers/providers/opencode.ts";
import { tmp } from "./helpers.ts";

interface MockEnvRecord {
  OPENCODE_CONFIG_CONTENT: string | null;
}

interface MockCli {
  bin: string;
  calls: () => string[][];
  envs: () => MockEnvRecord[];
  respond: (r: object | string) => void;
  respondSeq: (items: Array<object | string>) => void;
  setStderr: (s: string) => void;
  setExit: (code: number) => void;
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
bun -e 'console.log(JSON.stringify({ OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null }))' >> "$d/env.jsonl"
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
  const readJsonl = <T>(file: string): T[] =>
    existsSync(join(dir, file))
      ? readFileSync(join(dir, file), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as T)
      : [];
  respond(response);
  return {
    bin,
    respond,
    respondSeq,
    setStderr: (s: string) => writeFileSync(join(dir, "stderr.txt"), s),
    setExit: (code: number) => writeFileSync(join(dir, "exit.txt"), String(code)),
    setVersion: (v: string) => writeFileSync(join(dir, "version.txt"), v),
    calls: () => readJsonl<string[]>("calls.jsonl"),
    envs: () => readJsonl<MockEnvRecord>("env.jsonl"),
  };
}

const jsonl = (...events: object[]) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;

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

describe("codex and opencode adapters (hardened)", () => {
  let dir: string;
  let codex: MockCli;
  let opencode: MockCli;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = tmp("workers-b-test-");
    codex = mockCli(join(dir, "codex"), "codex", codexReply());
    opencode = mockCli(join(dir, "opencode"), "opencode", opencodeReply());
    codex.setVersion("0.1.0\n");
    opencode.setVersion("0.2.0\n");

    savedEnv = {
      CODEX_BIN: process.env.CODEX_BIN,
      KB_CODEX_MODEL: process.env.KB_CODEX_MODEL,
      OPENCODE_BIN: process.env.OPENCODE_BIN,
      KB_OPENCODE_MODEL: process.env.KB_OPENCODE_MODEL,
    };

    process.env.CODEX_BIN = codex.bin;
    process.env.OPENCODE_BIN = opencode.bin;
    delete process.env.KB_CODEX_MODEL;
    delete process.env.KB_OPENCODE_MODEL;
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  describe("codex adapter", () => {
    test("declares edits=false and shell=false, refuses code mode without spawning", async () => {
      expect(codexProvider.capabilities).toEqual({
        json: true,
        schema: false,
        edits: false,
        shell: false,
        resume: false,
      });

      const res = await codexProvider.run({ prompt: "edit files", mode: "code", cwd: dir });
      expect(res.status).toBe("unavailable");
      expect(res.text).toBe("");
      expect(res.error).toBe("code mode disabled: cannot enforce the command allowlist");
      expect(codex.calls()).toEqual([]);

      expect(() => buildCodexArgs({ prompt: "edit", mode: "code", cwd: dir }, "o4-mini")).toThrow(
        /code mode disabled/,
      );
    });

    test("passes read-only sandbox and ask-for-approval never flags in extract and review modes", async () => {
      const ex = await codexProvider.run({ prompt: "ex", mode: "extract", cwd: dir });
      const rev = await codexProvider.run({ prompt: "rev", mode: "review", cwd: dir, model: "o3" });
      expect(ex.status).toBe("ok");
      expect(rev.status).toBe("ok");

      const calls = codex.calls();
      expect(calls[0]).toEqual([
        "exec",
        "ex",
        "--json",
        "--model",
        "o4-mini",
        "--sandbox",
        "read-only",
        "--ask-for-approval",
        "never",
      ]);
      expect(calls[1]).toEqual([
        "exec",
        "rev",
        "--json",
        "--model",
        "o3",
        "--sandbox",
        "read-only",
        "--ask-for-approval",
        "never",
      ]);
    });

    test("rejects model starting with '-' without spawning", async () => {
      const cliFlag = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir, model: "-evil" });
      expect(cliFlag.status).toBe("failed");
      expect(cliFlag.error).toContain("-");
      expect(codex.calls()).toEqual([]);

      process.env.KB_CODEX_MODEL = "--sandbox=danger-full-access";
      const envFlag = await codexProvider.run({ prompt: "p", mode: "extract", cwd: dir });
      expect(envFlag.status).toBe("failed");
      expect(codex.calls()).toEqual([]);

      expect(() => buildCodexArgs({ prompt: "p", mode: "review", cwd: dir }, "--bad")).toThrow();
    });

    test("non-zero exit with text is not ok and classifies combined stderr/stdout", async () => {
      codex.respond(codexReply("partial answer"));
      codex.setExit(1);
      const plainFail = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(plainFail.status).toBe("failed");
      expect(plainFail.text).toBe("");
      expect(plainFail.error).toContain("exit 1");

      codex.setStderr("Rate limit exceeded (429)");
      const quotaFail = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(quotaFail.status).toBe("quota");
      expect(quotaFail.text).toBe("");
    });

    test("error or turn.failed event without message is not ok even with text", async () => {
      codex.respond(
        jsonl(
          { type: "item.completed", item: { type: "agent_message", text: "looks ok" } },
          { type: "error" },
        ),
      );
      const errNoMsg = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(errNoMsg.status).toBe("failed");
      expect(errNoMsg.text).toBe("");

      codex.respond(
        jsonl(
          { type: "item.completed", item: { type: "agent_message", text: "looks ok" } },
          { type: "turn.failed", error: { code: 429 } },
        ),
      );
      const turnFailedObj = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(turnFailedObj.status).toBe("quota");
      expect(turnFailedObj.text).toBe("");
    });

    test("ignores reasoning, tool, and non-assistant items; reads assistant/agent message text and content parts", async () => {
      codex.respond(
        jsonl(
          { type: "item.completed", item: { type: "reasoning", text: "secret chain of thought" } },
          { type: "item.completed", item: { type: "command_execution", text: "ls -la" } },
          { type: "item.completed", item: { type: "tool_call", text: "read_file" } },
          { type: "item.completed", item: { type: "message", role: "user", text: "user prompt" } },
        ),
      );
      const onlyIgnored = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(onlyIgnored.status).toBe("failed");
      expect(onlyIgnored.text).toBe("");

      codex.respond(
        jsonl(
          { type: "item.completed", item: { type: "agent_message", text: "final answer" } },
          { type: "item.completed", item: { type: "reasoning", text: "trailing thought" } },
          { type: "item.completed", item: { type: "mcp_tool_call", text: "trailing tool" } },
        ),
      );
      const keptAgent = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(keptAgent.status).toBe("ok");
      expect(keptAgent.text).toBe("final answer");

      codex.respond(
        jsonl({
          type: "item.completed",
          item: {
            type: "assistant_message",
            content: [
              { type: "reasoning", text: "skip me" },
              { type: "output_text", text: "hello " },
              { type: "text", text: "world" },
            ],
          },
        }),
      );
      const assistantParts = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(assistantParts.status).toBe("ok");
      expect(assistantParts.text).toBe("hello world");

      codex.respond(
        jsonl({
          type: "item.completed",
          item: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "from assistant role" }],
          },
        }),
      );
      const roleAssistant = await codexProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(roleAssistant.status).toBe("ok");
      expect(roleAssistant.text).toBe("from assistant role");
    });

    test("emulates schema with repair retry", async () => {
      codex.respondSeq([codexReply("bad json"), codexReply('{"ok": true}')]);
      const res = await codexProvider.run({
        prompt: "extract",
        mode: "extract",
        cwd: dir,
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      });
      expect(res.status).toBe("ok");
      expect(res.data).toEqual({ ok: true });
    });
  });

  describe("opencode adapter", () => {
    test("declares edits=false and shell=false, refuses code mode without spawning", async () => {
      expect(opencodeProvider.capabilities).toEqual({
        json: true,
        schema: false,
        edits: false,
        shell: false,
        resume: false,
      });

      const res = await opencodeProvider.run({ prompt: "edit files", mode: "code", cwd: dir });
      expect(res.status).toBe("unavailable");
      expect(res.text).toBe("");
      expect(res.error).toBe("code mode disabled: cannot enforce the command allowlist");
      expect(opencode.calls()).toEqual([]);

      expect(() => buildOpencodeArgs({ prompt: "edit", mode: "code", cwd: dir }, "openai/gpt-5")).toThrow(
        /code mode disabled/,
      );
    });

    test("passes restrictive OPENCODE_CONFIG_CONTENT env in read-only modes", async () => {
      const ex = await opencodeProvider.run({ prompt: "ex", mode: "extract", cwd: dir, model: "openai/gpt-5" });
      const rev = await opencodeProvider.run({ prompt: "rev", mode: "review", cwd: dir });
      expect(ex.status).toBe("ok");
      expect(rev.status).toBe("ok");

      expect(opencode.calls()[0]).toEqual(["run", "ex", "--format", "json", "--model", "openai/gpt-5"]);
      const expectedConfig = JSON.stringify({ permission: { edit: "deny", bash: "deny", webfetch: "deny" } });
      expect(opencode.envs()).toEqual([
        { OPENCODE_CONFIG_CONTENT: expectedConfig },
        { OPENCODE_CONFIG_CONTENT: expectedConfig },
      ]);
    });

    test("rejects model starting with '-' without spawning", async () => {
      const cliFlag = await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir, model: "-evil" });
      expect(cliFlag.status).toBe("failed");
      expect(cliFlag.error).toContain("-");
      expect(opencode.calls()).toEqual([]);

      process.env.KB_OPENCODE_MODEL = "--help";
      const envFlag = await opencodeProvider.run({ prompt: "p", mode: "extract", cwd: dir });
      expect(envFlag.status).toBe("failed");
      expect(opencode.calls()).toEqual([]);

      expect(() => buildOpencodeArgs({ prompt: "p", mode: "review", cwd: dir }, "--bad")).toThrow();
    });

    test("non-zero exit with text is not ok and classifies combined stderr/stdout", async () => {
      opencode.respond(opencodeReply("partial answer"));
      opencode.setExit(1);
      const plainFail = await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(plainFail.status).toBe("failed");
      expect(plainFail.text).toBe("");
      expect(plainFail.error).toContain("exit 1");

      opencode.setStderr("Unauthorized: API key missing");
      const authFail = await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(authFail.status).toBe("auth");
      expect(authFail.text).toBe("");
    });

    test("error event without message is not ok even with text", async () => {
      opencode.respond(
        jsonl(
          { type: "text", sessionID: "s1", part: { text: "partial text" } },
          { type: "error" },
        ),
      );
      const errNoMsg = await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(errNoMsg.status).toBe("failed");
      expect(errNoMsg.text).toBe("");

      opencode.respond(jsonl({ type: "error", error: { status: 429 } }));
      const errQuotaObj = await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(errQuotaObj.status).toBe("quota");
      expect(errQuotaObj.text).toBe("");
    });

    test("maps 'Model unavailable: x' to unavailable", async () => {
      opencode.respond(jsonl({ type: "error", error: { data: { message: "Model unavailable: x" } } }));
      const eventUnavail = await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(eventUnavail.status).toBe("unavailable");
      expect(eventUnavail.text).toBe("");

      opencode.respond("Model unavailable: x");
      opencode.setExit(1);
      const exitUnavail = await opencodeProvider.run({ prompt: "p", mode: "review", cwd: dir });
      expect(exitUnavail.status).toBe("unavailable");
      expect(exitUnavail.text).toBe("");
    });

    test("emulates schema with repair retry", async () => {
      opencode.respondSeq([opencodeReply("not json"), opencodeReply('{"ok": true}')]);
      const res = await opencodeProvider.run({
        prompt: "extract",
        mode: "extract",
        cwd: dir,
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      });
      expect(res.status).toBe("ok");
      expect(res.data).toEqual({ ok: true });
    });
  });
});
