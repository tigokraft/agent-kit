import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { denyPrefixes } from "../src/workers/allowlist.ts";
import { agyProvider, claudeProvider, copilotProvider, geminiProvider } from "../src/workers/providers/index.ts";
import { tmp } from "./helpers.ts";

interface MockCli {
  bin: string;
  calls: () => string[][];
  respond: (r: object | string) => void;
  respondSeq: (items: Array<object | string>) => void;
  setStderr: (s: string) => void;
  setExit: (code: number) => void;
}

function mockCli(dir: string, name: string, response: object | string): MockCli {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, name);
  writeFileSync(
    bin,
    `#!/bin/sh
d="$(dirname "$0")"
bun -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> "$d/calls.jsonl"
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
    calls: () =>
      existsSync(join(dir, "calls.jsonl"))
        ? readFileSync(join(dir, "calls.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
        : [],
  };
}

const jsonl = (...events: object[]) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;

const agyReply = (overrides: Record<string, unknown> = {}) => ({
  conversation_id: "agy-conv-1",
  status: "SUCCESS",
  response: "done",
  usage: { input_tokens: 10, output_tokens: 5 },
  ...overrides,
});

const claudeReply = (overrides: Record<string, unknown> = {}) => ({
  type: "result",
  is_error: false,
  result: "done",
  session_id: "claude-sess-1",
  usage: { input_tokens: 10, output_tokens: 5 },
  ...overrides,
});

const copilotReply = (text = "done") =>
  jsonl(
    { type: "session.start", data: { sessionId: "copilot-sess-1" } },
    { type: "assistant.message", data: { content: text } },
    { type: "result", sessionId: "copilot-sess-1", exitCode: 0, usage: { input_tokens: 10, output_tokens: 5 } },
  );

const geminiReply = (overrides: Record<string, unknown> = {}) => ({
  session_id: "gemini-sess-1",
  response: "done",
  stats: { models: { "gemini-2.5-pro": { tokens: { prompt: 10, candidates: 5 } } } },
  ...overrides,
});

function flagValues(args: string[], flag: string): string[] {
  const idx = args.indexOf(flag);
  if (idx === -1) return [];
  const out: string[] = [];
  for (let i = idx + 1; i < args.length; i++) {
    if (args[i].startsWith("--")) break;
    out.push(args[i]);
  }
  return out;
}

describe("workers adapters hardening (claude, copilot, agy, gemini)", () => {
  let dir: string;
  let agy: MockCli;
  let claude: MockCli;
  let copilot: MockCli;
  let gemini: MockCli;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = tmp("workers-adapters-a-");
    agy = mockCli(join(dir, "agy"), "agy", agyReply());
    claude = mockCli(join(dir, "claude"), "claude", claudeReply());
    copilot = mockCli(join(dir, "copilot"), "copilot", copilotReply());
    gemini = mockCli(join(dir, "gemini"), "gemini", geminiReply());

    savedEnv = {
      AGY_BIN: process.env.AGY_BIN,
      CLAUDE_BIN: process.env.CLAUDE_BIN,
      COPILOT_BIN: process.env.COPILOT_BIN,
      KB_COPILOT_MODEL: process.env.KB_COPILOT_MODEL,
      GEMINI_BIN: process.env.GEMINI_BIN,
      KB_GEMINI_MODEL: process.env.KB_GEMINI_MODEL,
    };

    process.env.AGY_BIN = agy.bin;
    process.env.CLAUDE_BIN = claude.bin;
    process.env.COPILOT_BIN = copilot.bin;
    process.env.GEMINI_BIN = gemini.bin;
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("non-zero exit code with produced text is not ok", async () => {
    copilot.respond(copilotReply("partial output"));
    copilot.setExit(1);
    const copilotRes = await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(copilotRes.status).not.toBe("ok");
    expect(copilotRes.status).toBe("failed");

    gemini.respond(geminiReply({ response: "partial output" }));
    gemini.setExit(1);
    const geminiRes = await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(geminiRes.status).not.toBe("ok");
    expect(geminiRes.status).toBe("failed");

    claude.respond(claudeReply({ result: "partial output", is_error: false }));
    claude.setExit(1);
    const claudeRes = await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(claudeRes.status).not.toBe("ok");
    expect(claudeRes.status).toBe("failed");

    agy.respond(agyReply({ status: "SUCCESS", response: "partial output" }));
    agy.setExit(1);
    const agyRes = await agyProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(agyRes.status).not.toBe("ok");
    expect(agyRes.status).toBe("failed");
  });

  test("error object without message is not ok across all adapters", async () => {
    claude.respond(claudeReply({ is_error: false, result: "ok text", error: { code: 500 } }));
    const claudeRes = await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(claudeRes.status).not.toBe("ok");
    expect(claudeRes.status).toBe("failed");

    copilot.respond(
      jsonl(
        { type: "session.start", data: { sessionId: "s-1" } },
        { type: "assistant.message", data: { content: "ok text" } },
        { type: "session.error", data: { code: 500 } },
      ),
    );
    const copilotRes = await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(copilotRes.status).not.toBe("ok");
    expect(copilotRes.status).toBe("failed");

    gemini.respond(geminiReply({ response: "ok text", error: { code: 500 } }));
    const geminiRes = await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(geminiRes.status).not.toBe("ok");
    expect(geminiRes.status).toBe("failed");

    agy.respond(agyReply({ status: "SUCCESS", response: "ok text", error: { code: 500 } }));
    const agyRes = await agyProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(agyRes.status).not.toBe("ok");
    expect(agyRes.status).toBe("failed");
  });

  test("combines stderr and stdout for error classification (auth in stdout with warning on stderr)", async () => {
    claude.setStderr("Warning: deprecated option");
    claude.respond("Authentication required: please oauth login");
    claude.setExit(1);
    expect((await claudeProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

    copilot.setStderr("Warning: deprecated option");
    copilot.respond("Error: please sign in to authenticate");
    copilot.setExit(1);
    expect((await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

    gemini.setStderr("Warning: experimental flag");
    gemini.respond("OAuth login required");
    gemini.setExit(1);
    expect((await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");

    agy.setStderr("Warning: slow network");
    agy.respond("Please login again (auth expired)");
    agy.setExit(1);
    expect((await agyProvider.run({ prompt: "p", mode: "review", cwd: dir })).status).toBe("auth");
  });

  test("agy keeps quick-empty quota heuristic and delegates non-empty errors to classifyStatus", async () => {
    agy.respond({ status: "ERROR", response: "" });
    expect((await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir })).status).toBe("quota");

    agy.respond({ status: "ERROR", response: "model_not_found: xyz" });
    expect((await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir })).status).toBe("unavailable");

    agy.respond({ status: "ERROR", response: "429 resource_exhausted" });
    expect((await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir })).status).toBe("quota");
  });

  test("schema failure returns failed and guards non-string response/result fields", async () => {
    const schema = { type: "object", properties: { ok: { type: "boolean" } } };

    claude.respond(claudeReply({ result: "plain text without json" }));
    const claudeBad = await claudeProvider.run({ prompt: "p", mode: "extract", cwd: dir, schema });
    expect(claudeBad.status).toBe("failed");

    claude.respond(claudeReply({ result: { notAString: true } }));
    const claudeNonStr = await claudeProvider.run({ prompt: "p", mode: "extract", cwd: dir, schema });
    expect(claudeNonStr.status).toBe("failed");

    agy.respond(agyReply({ response: { notAString: true } }));
    const agyNonStr = await agyProvider.run({ prompt: "p", mode: "extract", cwd: dir, schema });
    expect(agyNonStr.status).toBe("failed");
  });

  test("claude code mode sanitizes allowlist, emits full deny list, and isolates settings/MCP", async () => {
    await claudeProvider.run({
      prompt: "code it",
      mode: "code",
      cwd: dir,
      allow: ["  bun   test  ", "git push", "bun test; rm -rf /", "curl https://example.com"],
    });

    const args = claude.calls()[0];
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("project");

    const allowed = flagValues(args, "--allowed-tools");
    expect(allowed).toContain("Bash(bun test:*)");
    expect(allowed.some((t) => t.includes("git push"))).toBe(false);
    expect(allowed.some((t) => t.includes("rm -rf"))).toBe(false);
    expect(allowed.some((t) => t.includes("curl"))).toBe(false);

    const disallowed = flagValues(args, "--disallowed-tools");
    for (const prefix of denyPrefixes()) {
      expect(disallowed).toContain(`Bash(${prefix}:*)`);
    }
    for (const tool of ["WebFetch", "WebSearch", "Read(~/**)", "Read(/etc/**)", "Edit(.git/**)", "Write(.git/**)"]) {
      expect(disallowed).toContain(tool);
    }

    // Rejected prefixes are recorded in error/notes on the result.
    claude.respond(claudeReply({ result: "ok" }));
    const res = await claudeProvider.run({
      prompt: "code it",
      mode: "code",
      cwd: dir,
      allow: ["bun test", "curl https://example.com"],
    });
    expect(res.status).toBe("ok");
    expect(res.error).toContain("curl");
  });

  test("claude read-only modes deny WebFetch and WebSearch", async () => {
    await claudeProvider.run({ prompt: "ex", mode: "extract", cwd: dir });
    await claudeProvider.run({ prompt: "rev", mode: "review", cwd: dir });

    for (const args of claude.calls()) {
      const disallowed = flagValues(args, "--disallowed-tools");
      expect(disallowed).toEqual(["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "WebFetch", "WebSearch"]);
    }
  });

  test("copilot code and read-only modes sanitize allowlist, deny denyPrefixes and url, never pass --allow-all", async () => {
    const res = await copilotProvider.run({
      prompt: "code it",
      mode: "code",
      cwd: dir,
      allow: ["  bun   test  ", "git push", "wget http://evil", "bun test && echo hi"],
    });

    expect(res.status).toBe("ok");
    expect(res.error).toContain("git push");
    expect(res.error).toContain("wget");

    const codeArgs = copilot.calls()[0];
    expect(codeArgs).not.toContain("--allow-all");
    expect(codeArgs).not.toContain("--allow-all-tools");
    expect(codeArgs).not.toContain("--allow-all-urls");
    expect(codeArgs).not.toContain("--yolo");

    const allowedTools: string[] = [];
    const deniedTools: string[] = [];
    for (let i = 0; i < codeArgs.length; i++) {
      if (codeArgs[i] === "--allow-tool") allowedTools.push(codeArgs[i + 1]);
      if (codeArgs[i] === "--deny-tool") deniedTools.push(codeArgs[i + 1]);
    }

    expect(allowedTools).toContain("write");
    expect(allowedTools).toContain("shell(bun test:*)");
    expect(allowedTools.some((t) => t.includes("git push"))).toBe(false);
    expect(allowedTools.some((t) => t.includes("wget"))).toBe(false);
    expect(allowedTools.some((t) => t.includes("echo hi"))).toBe(false);

    for (const prefix of denyPrefixes()) {
      expect(deniedTools).toContain(`shell(${prefix})`);
    }
    expect(deniedTools).toContain("url");

    await copilotProvider.run({ prompt: "ex", mode: "extract", cwd: dir });
    await copilotProvider.run({ prompt: "rev", mode: "review", cwd: dir });
    for (const roArgs of copilot.calls().slice(1)) {
      expect(roArgs).not.toContain("--allow-all");
      const roDenied: string[] = [];
      for (let i = 0; i < roArgs.length; i++) {
        if (roArgs[i] === "--deny-tool") roDenied.push(roArgs[i + 1]);
      }
      expect(roDenied).toContain("shell");
      expect(roDenied).toContain("write");
      expect(roDenied).toContain("url");
    }
  });

  test("gemini never uses yolo and keeps shell false in code mode", async () => {
    expect(geminiProvider.capabilities.shell).toBe(false);
    await geminiProvider.run({ prompt: "code it", mode: "code", cwd: dir });
    await geminiProvider.run({ prompt: "rev", mode: "review", cwd: dir });

    const calls = gemini.calls();
    expect(calls[0]).toContain("--approval-mode");
    expect(calls[0][calls[0].indexOf("--approval-mode") + 1]).toBe("auto_edit");
    expect(calls[0]).not.toContain("--yolo");
    expect(calls[0]).not.toContain("-y");

    expect(calls[1][calls[1].indexOf("--approval-mode") + 1]).toBe("plan");
    expect(calls[1]).not.toContain("--yolo");
    expect(calls[1]).not.toContain("-y");
  });

  test("rejects model values starting with '-' across all adapters without spawning", async () => {
    for (const provider of [claudeProvider, copilotProvider, agyProvider, geminiProvider]) {
      const res = await provider.run({ prompt: "p", mode: "review", cwd: dir, model: "--evil-flag" });
      expect(res.status).toBe("failed");
      expect(res.error).toBe("invalid model");
    }

    process.env.KB_COPILOT_MODEL = "-bad";
    const copilotEnvRes = await copilotProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(copilotEnvRes.status).toBe("failed");
    expect(copilotEnvRes.error).toBe("invalid model");

    process.env.KB_GEMINI_MODEL = "-bad";
    const geminiEnvRes = await geminiProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(geminiEnvRes.status).toBe("failed");
    expect(geminiEnvRes.error).toBe("invalid model");

    expect(claude.calls()).toHaveLength(0);
    expect(copilot.calls()).toHaveLength(0);
    expect(agy.calls()).toHaveLength(0);
    expect(gemini.calls()).toHaveLength(0);
  });
});
