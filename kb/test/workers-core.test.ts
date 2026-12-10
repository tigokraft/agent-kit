import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GIT_READONLY,
  NEVER,
  allowFromTest,
  denyPrefixes,
  isAllowed,
  sanitizeAllow,
} from "../src/workers/allowlist.ts";
import { agyProvider } from "../src/workers/providers/agy.ts";
import {
  classifyStatus,
  parseJsonText,
  runWithSchemaEmulation,
  stripCodeFences,
} from "../src/workers/providers/shared.ts";
import {
  MAX_OUTPUT_BYTES,
  isEnoent,
  spawnProcess,
  workerEnv,
} from "../src/workers/providers/spawn.ts";
import type { RunRequest, RunResult } from "../src/workers/types.ts";
import { tmp } from "./helpers.ts";

describe("allowlist (core)", () => {
  test("GIT_READONLY, denyPrefixes, and NEVER contract", () => {
    expect(GIT_READONLY).toEqual(["git status", "git diff", "git log", "git show"]);
    const denied = denyPrefixes();
    expect(NEVER).toEqual(denied);
    expect(denied).toContain("git push");
    expect(denied).toContain("git diff --output");
    expect(denied).toContain("git log --output");
    expect(denied).toContain("git show --output");
    expect(denied).toContain("curl");
    expect(denied).toContain("npx");
    expect(denied).toContain("bunx");
    expect(denied).toContain("rm");

    // Mutating the returned array must not affect subsequent calls.
    denied.push("extra");
    expect(denyPrefixes()).not.toContain("extra");
  });

  test("sanitizeAllow accepts known runners, normalizes whitespace, and rejects unsafe prefixes with reasons", () => {
    const valid = [
      "  bun   test   kb/test/workers-core.test.ts  ",
      "bun   run   typecheck",
      "bun run test:unit",
      "npm test",
      "npm run build_all",
      "pnpm test",
      "pnpm run lint-fix",
      "yarn test",
      "cargo test -- --nocapture",
      "cargo check",
      "cargo clippy",
      "go test ./...",
      "go vet ./...",
      "pytest -k test_foo",
      "python -m pytest -q",
      "tsc --noEmit",
      "git status -s",
      "git diff",
      "git log",
      "git show",
      "bun test",
    ];
    const okRes = sanitizeAllow(valid);
    expect(okRes.rejected).toEqual([]);
    expect(okRes.allowed).toEqual([
      "bun test kb/test/workers-core.test.ts",
      "bun run typecheck",
      "bun run test:unit",
      "npm test",
      "npm run build_all",
      "pnpm test",
      "pnpm run lint-fix",
      "yarn test",
      "cargo test -- --nocapture",
      "cargo check",
      "cargo clippy",
      "go test ./...",
      "go vet ./...",
      "pytest -k test_foo",
      "python -m pytest -q",
      "tsc --noEmit",
      "git status -s",
      "git diff",
      "git log",
      "git show",
      "bun test",
    ]);

    const unsafe = [
      "bun test $(whoami)",
      "bun test `id`",
      "bun test > /tmp/out",
      "bun test < /tmp/in",
      "bun test & rm -rf /",
      "bun test | cat",
      "bun test; id",
      "bun test (sub)",
      "bun test {a,b}",
      "bun test\nrm -rf /",
      'bun test "quoted"',
      "bun test 'quoted'",
      "bun test \\n",
      "FOO=bar bun test",
      "bun test NODE_ENV=test",
      "sh -c ls",
      "bash script.sh",
      "zsh -c id",
      "env bun test",
      "node -e process.exit(0)",
      "python script.py",
      "python3 -m pytest",
      "bun run",
      "npm run",
      "pnpm run",
      "bun run ../evil",
      "bun run --watch",
      "npx tsc",
      "bunx tsc",
      "bun x tsc",
      "bun test *.test.ts",
      "ls -la",
      "   ",
    ];
    const badRes = sanitizeAllow(unsafe);
    expect(badRes.allowed).toEqual([]);
    expect(badRes.rejected).toHaveLength(unsafe.length);
    for (const item of badRes.rejected) {
      expect(typeof item.reason).toBe("string");
      expect(item.reason.trim().length).toBeGreaterThan(0);
    }
  });

  test("rejects git --output and whitespace-normalized deny prefixes", () => {
    const res = sanitizeAllow([
      "git diff --output /tmp/patch",
      "git diff --output=/tmp/patch",
      "git log --output=/tmp/log",
      "git show --output /tmp/show",
      "  git   push   origin  main ",
      "  bun   add   zod ",
      "  pip   install   requests ",
      "  rm   -rf   / ",
    ]);
    expect(res.allowed).toEqual([]);
    expect(res.rejected).toHaveLength(8);
    for (const r of res.rejected) {
      expect(r.reason.length).toBeGreaterThan(0);
    }
  });

  test("allowFromTest splits quote-aware on operators and newlines, drops cd, and appends GIT_READONLY", () => {
    const res = allowFromTest(
      'cd kb && bun test\n"npm" test || bun run typecheck; bun test -t "a && b" | cat && curl https://x',
    );
    expect(res.allowed).toEqual([
      "bun test",
      "bun run typecheck",
      "git status",
      "git diff",
      "git log",
      "git show",
    ]);
    expect(res.rejected.map((r) => r.prefix)).toEqual([
      '"npm" test',
      'bun test -t "a && b"',
      "cat",
      "curl https://x",
    ]);

    const simple = allowFromTest("cd kb && bun test && git status");
    expect(simple).toEqual({
      allowed: ["bun test", "git status", "git diff", "git log", "git show"],
      rejected: [],
    });
  });

  test("isAllowed enforces metacharacters, token-prefix matching, and deny precedence", () => {
    const { allowed } = allowFromTest("cd kb && bun test && bun run typecheck");

    expect(isAllowed("bun test", allowed)).toBe(true);
    expect(isAllowed("  bun   test   kb/test/workers-core.test.ts  ", allowed)).toBe(true);
    expect(isAllowed("bun run typecheck", allowed)).toBe(true);
    expect(isAllowed("git status -s", allowed)).toBe(true);
    expect(isAllowed("git diff HEAD~1", allowed)).toBe(true);

    expect(isAllowed("", allowed)).toBe(false);
    expect(isAllowed("   ", allowed)).toBe(false);
    expect(isAllowed("bun testing", allowed)).toBe(false);
    expect(isAllowed("bun testx", allowed)).toBe(false);

    // Metacharacters rejected even when prefix matches
    expect(isAllowed("bun test && ls", allowed)).toBe(false);
    expect(isAllowed("bun test; id", allowed)).toBe(false);
    expect(isAllowed("bun test | head", allowed)).toBe(false);
    expect(isAllowed("bun test > /tmp/x", allowed)).toBe(false);
    expect(isAllowed("bun test $(id)", allowed)).toBe(false);
    expect(isAllowed("bun test `id`", allowed)).toBe(false);
    expect(isAllowed("bun test\nid", allowed)).toBe(false);
    expect(isAllowed('bun test "foo"', allowed)).toBe(false);

    // Deny wins over allow (including whitespace-normalized and git --output)
    expect(isAllowed("  git   push  origin", ["git push", ...allowed])).toBe(false);
    expect(isAllowed("  bun   add   zod", ["bun add", ...allowed])).toBe(false);
    expect(isAllowed("git diff --output /tmp/out", allowed)).toBe(false);
    expect(isAllowed("git   diff   --output   /tmp/out", allowed)).toBe(false);
    expect(isAllowed("git diff --output=/tmp/out", allowed)).toBe(false);
    expect(isAllowed("git diff HEAD --output=/tmp/out", allowed)).toBe(false);
    expect(isAllowed("git log -n 5 --output=/tmp/out", allowed)).toBe(false);
    expect(isAllowed("git show HEAD --output /tmp/out", allowed)).toBe(false);

    for (const bad of denyPrefixes()) {
      expect(isAllowed(bad, [bad, ...allowed])).toBe(false);
    }
  });
});

describe("spawn (core)", () => {
  let dir: string;
  const savedKeys = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "NPM_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_ACCESS_KEY_ID",
    "SSH_AUTH_SOCK",
    "COPILOT_ALLOW_ALL",
    "UNRELATED_SECRET",
    "ANTHROPIC_API_KEY",
    "CLAUDE_TEST_FLAG",
    "COPILOT_MODEL",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
    "OPENCODE_MODEL",
    "CODEX_MODEL",
    "AGY_BIN",
    "KB_HOME",
    "XDG_CONFIG_HOME",
    "GH_HOST",
  ];
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = tmp("workers-core-");
    savedEnv = {};
    for (const k of savedKeys) savedEnv[k] = process.env[k];
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("workerEnv scrubs sensitive vars, keeps allowlisted vars, and merges extra", () => {
    process.env.GH_TOKEN = "ghp_secret";
    process.env.GITHUB_TOKEN = "ghs_secret";
    process.env.NPM_TOKEN = "npm_secret";
    process.env.AWS_SECRET_ACCESS_KEY = "aws_secret";
    process.env.AWS_ACCESS_KEY_ID = "aws_key";
    process.env.SSH_AUTH_SOCK = "/tmp/ssh-agent.sock";
    process.env.COPILOT_ALLOW_ALL = "true";
    process.env.UNRELATED_SECRET = "nope";

    process.env.ANTHROPIC_API_KEY = "sk-ant-123";
    process.env.CLAUDE_TEST_FLAG = "1";
    process.env.COPILOT_MODEL = "gpt-5.6";
    process.env.GEMINI_API_KEY = "gem-123";
    process.env.OPENAI_API_KEY = "sk-oai-123";
    process.env.OPENCODE_MODEL = "oc-1";
    process.env.CODEX_MODEL = "o4-mini";
    process.env.AGY_BIN = "/usr/local/bin/agy";
    process.env.KB_HOME = "/tmp/kb";
    process.env.XDG_CONFIG_HOME = "/tmp/xdg";
    process.env.GH_HOST = "github.com";

    const env = workerEnv({ EXTRA_VAR: "hello", CLAUDE_TEST_FLAG: undefined });

    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.COPILOT_ALLOW_ALL).toBeUndefined();
    expect(env.UNRELATED_SECRET).toBeUndefined();

    expect(env.PATH).toBe(process.env.PATH as string);
    expect(env.HOME).toBe(process.env.HOME as string);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-123");
    expect(env.CLAUDE_TEST_FLAG).toBeUndefined();
    expect(env.COPILOT_MODEL).toBe("gpt-5.6");
    expect(env.GEMINI_API_KEY).toBe("gem-123");
    expect(env.OPENAI_API_KEY).toBe("sk-oai-123");
    expect(env.OPENCODE_MODEL).toBe("oc-1");
    expect(env.CODEX_MODEL).toBe("o4-mini");
    expect(env.AGY_BIN).toBe("/usr/local/bin/agy");
    expect(env.KB_HOME).toBe("/tmp/kb");
    expect(env.XDG_CONFIG_HOME).toBe("/tmp/xdg");
    expect(env.GH_HOST).toBe("github.com");
    expect(env.EXTRA_VAR).toBe("hello");
  });

  test("spawnProcess uses workerEnv by default and merges opts.env over workerEnv", async () => {
    process.env.GH_TOKEN = "ghp_secret";
    process.env.COPILOT_ALLOW_ALL = "true";
    process.env.ANTHROPIC_API_KEY = "sk-ant-123";

    const script =
      "console.log(JSON.stringify({ gh: process.env.GH_TOKEN ?? null, allowAll: process.env.COPILOT_ALLOW_ALL ?? null, ant: process.env.ANTHROPIC_API_KEY ?? null, home: Boolean(process.env.HOME), custom: process.env.CUSTOM_OPT ?? null }))";

    const defRes = await spawnProcess([process.execPath, "-e", script], { cwd: dir });
    expect(defRes.code).toBe(0);
    expect(JSON.parse(defRes.stdout)).toEqual({
      gh: null,
      allowAll: null,
      ant: "sk-ant-123",
      home: true,
      custom: null,
    });

    const optRes = await spawnProcess([process.execPath, "-e", script], {
      cwd: dir,
      env: { CUSTOM_OPT: "yes" },
    });
    expect(optRes.code).toBe(0);
    expect(JSON.parse(optRes.stdout)).toEqual({
      gh: null,
      allowAll: null,
      ant: "sk-ant-123",
      home: true,
      custom: "yes",
    });
  });

  test("timeout kills child and grandchild process group and returns quickly", async () => {
    const scriptPath = join(dir, "grandchild.sh");
    const pidFile = join(dir, "grandchild.pid");
    writeFileSync(
      scriptPath,
      `#!/bin/sh
sleep 30 &
echo "$!" > "${pidFile}"
wait
`,
      { mode: 0o755 },
    );

    const res = await spawnProcess([scriptPath], { cwd: dir, timeoutS: 0.4 });
    expect(res.timedOut).toBe(true);
    expect(res.durationS).toBeLessThan(5);
    expect(existsSync(pidFile)).toBe(true);

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    try {
      expect(() => process.kill(grandchildPid, 0)).toThrow();
    } finally {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {}
    }
  });

  test("caps pipe draining after process exits if a descendant keeps stdout open", async () => {
    const scriptPath = join(dir, "leak-pipe.sh");
    const pidFile = join(dir, "leak.pid");
    writeFileSync(
      scriptPath,
      `#!/bin/sh
sleep 15 &
echo "$!" > "${pidFile}"
echo "before-exit"
exit 0
`,
      { mode: 0o755 },
    );

    try {
      const res = await spawnProcess([scriptPath], { cwd: dir, timeoutS: 10 });
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("before-exit");
      expect(res.durationS).toBeLessThan(5);
    } finally {
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    }
  });

  test("caps stdout and stderr at 8 MB each and sets truncated true", async () => {
    const small = await spawnProcess([process.execPath, "-e", 'process.stdout.write("hi")'], { cwd: dir });
    expect(small.code).toBe(0);
    expect(small.truncated).toBe(false);
    expect(small.stdout).toBe("hi");

    const bigOut = await spawnProcess(
      [process.execPath, "-e", 'process.stdout.write("a".repeat(9 * 1024 * 1024))'],
      { cwd: dir },
    );
    expect(bigOut.code).toBe(0);
    expect(bigOut.truncated).toBe(true);
    expect(Buffer.byteLength(bigOut.stdout, "utf8")).toBe(MAX_OUTPUT_BYTES);

    const bigErr = await spawnProcess(
      [process.execPath, "-e", 'process.stderr.write("b".repeat(9 * 1024 * 1024))'],
      { cwd: dir },
    );
    expect(bigErr.code).toBe(0);
    expect(bigErr.truncated).toBe(true);
    expect(Buffer.byteLength(bigErr.stderr, "utf8")).toBe(MAX_OUTPUT_BYTES);
  });

  test("distinguishes missing cwd (failed) from missing binary (unavailable)", async () => {
    const missingCwd = join(dir, "does-not-exist-dir");
    const cwdRes = await spawnProcess([process.execPath, "-e", "console.log(1)"], { cwd: missingCwd });
    expect(cwdRes.spawnError).toBeDefined();
    expect(cwdRes.spawnError?.message).toBe(`cwd not found: ${missingCwd}`);
    expect(isEnoent(cwdRes.spawnError)).toBe(false);

    const fakeAgy = join(dir, "fake-agy");
    mkdirSync(dir, { recursive: true });
    writeFileSync(fakeAgy, "#!/bin/sh\necho '{}'\n", { mode: 0o755 });
    process.env.AGY_BIN = fakeAgy;

    const agyMissingCwd = await agyProvider.run({ prompt: "p", mode: "review", cwd: missingCwd });
    expect(agyMissingCwd.status).toBe("failed");
    expect(agyMissingCwd.error).toBe(`cwd not found: ${missingCwd}`);

    const missingBin = join(dir, "missing-binary");
    const binRes = await spawnProcess([missingBin], { cwd: dir });
    expect(binRes.spawnError).toBeDefined();
    expect(isEnoent(binRes.spawnError)).toBe(true);

    process.env.AGY_BIN = missingBin;
    const agyMissingBin = await agyProvider.run({ prompt: "p", mode: "review", cwd: dir });
    expect(agyMissingBin.status).toBe("unavailable");
  });
});

describe("shared (core)", () => {
  test("stripCodeFences tries each fenced block until JSON parses, then whole text, then balanced braces", () => {
    const twoBlocksFirstNotJson = [
      "Here is some code:",
      "```ts",
      "const x = { a: 1 };",
      "```",
      "And the JSON:",
      "```json",
      '{"ok": true, "n": 2}',
      "```",
    ].join("\n");
    expect(stripCodeFences(twoBlocksFirstNotJson)).toBe('{"ok": true, "n": 2}');
    expect(parseJsonText(twoBlocksFirstNotJson)).toEqual({ ok: true, data: { ok: true, n: 2 } });

    const twoBlocksFirstBadJson = "```json\n{bad\n```\n```json\n{\"second\": 1}\n```";
    expect(stripCodeFences(twoBlocksFirstBadJson)).toBe('{"second": 1}');

    const twoValidBlocks = '```json\n{"first": 1}\n```\n```json\n{"second": 2}\n```';
    expect(stripCodeFences(twoValidBlocks)).toBe('{"first": 1}');

    expect(stripCodeFences("  [1, 2, 3]  ")).toBe("[1, 2, 3]");
    expect(parseJsonText("  [1, 2, 3]  ")).toEqual({ ok: true, data: [1, 2, 3] });

    const proseWithBalancedSpan = 'Note {not json} -> result: {"a": {"b": "}"}} trailing } text';
    expect(stripCodeFences(proseWithBalancedSpan)).toBe('{"a": {"b": "}"}}');
    expect(parseJsonText(proseWithBalancedSpan)).toEqual({ ok: true, data: { a: { b: "}" } } });
  });

  test("classifyStatus covers auth, quota, unavailable, and fallback to failed", () => {
    expect(classifyStatus("Please authenticate again")).toBe("auth");
    expect(classifyStatus("OAuth token expired")).toBe("auth");
    expect(classifyStatus("Please login first")).toBe("auth");
    expect(classifyStatus("Please sign in to continue")).toBe("auth");
    expect(classifyStatus("401 Unauthorized")).toBe("auth");
    expect(classifyStatus("Invalid API key")).toBe("auth");
    expect(classifyStatus("Missing credential")).toBe("auth");

    expect(classifyStatus("Quota exceeded")).toBe("quota");
    expect(classifyStatus("Rate limit reached")).toBe("quota");
    expect(classifyStatus("HTTP 429 Too Many Requests")).toBe("quota");
    expect(classifyStatus("RESOURCE_EXHAUSTED")).toBe("quota");
    expect(classifyStatus("5 hour usage limit exceeded")).toBe("quota");
    expect(classifyStatus("Premium request limit reached")).toBe("quota");

    expect(classifyStatus("Model is not available")).toBe("unavailable");
    expect(classifyStatus("Service unavailable")).toBe("unavailable");
    expect(classifyStatus("Client is no longer supported")).toBe("unavailable");
    expect(classifyStatus("Error authenticating: IneligibleTierError")).toBe("unavailable");
    expect(classifyStatus("Unknown model: foo-bar")).toBe("unavailable");

    expect(classifyStatus("Unexpected internal error")).toBe("failed");
  });

  test("runWithSchemaEmulation repair retry resumes first.conversationId only when supported, else starts fresh", async () => {
    const schema = { type: "object", properties: { ok: { type: "boolean" } } };
    const req: RunRequest = {
      prompt: "extract",
      mode: "extract",
      cwd: "/tmp",
      schema,
      resume: "orig-conv",
    };

    const resumeCalls: Array<{ prompt: string; resume?: string }> = [];
    const resSupported = await runWithSchemaEmulation(
      req,
      async (prompt, resume): Promise<RunResult> => {
        resumeCalls.push({ prompt, resume });
        if (resumeCalls.length === 1) {
          return {
            status: "ok",
            provider: "copilot",
            model: "m",
            text: "not json",
            tokens: { input: 10, output: 5 },
            durationS: 1,
            conversationId: "first-conv",
          };
        }
        return {
          status: "ok",
          provider: "copilot",
          model: "m",
          text: '{"ok": true}',
          tokens: { input: 20, output: 10 },
          durationS: 2,
          conversationId: "first-conv",
        };
      },
      { supportsResume: true },
    );
    expect(resSupported.status).toBe("ok");
    expect(resSupported.data).toEqual({ ok: true });
    expect(resSupported.tokens).toEqual({ input: 30, output: 15 });
    expect(resSupported.durationS).toBe(3);
    expect(resumeCalls.map((c) => c.resume)).toEqual(["orig-conv", "first-conv"]);

    const noResumeCalls: Array<{ prompt: string; resume?: string }> = [];
    const resUnsupported = await runWithSchemaEmulation(
      req,
      async (prompt, resume): Promise<RunResult> => {
        noResumeCalls.push({ prompt, resume });
        if (noResumeCalls.length === 1) {
          return {
            status: "ok",
            provider: "codex",
            model: "m",
            text: "still not json",
            tokens: { input: 10, output: 5 },
            durationS: 1,
            conversationId: "thread-1",
          };
        }
        return {
          status: "ok",
          provider: "codex",
          model: "m",
          text: '{"ok": false}',
          tokens: { input: 12, output: 6 },
          durationS: 1.5,
        };
      },
      { supportsResume: false },
    );
    expect(resUnsupported.status).toBe("ok");
    expect(resUnsupported.data).toEqual({ ok: false });
    expect(noResumeCalls.map((c) => c.resume)).toEqual(["orig-conv", undefined]);

    const missingIdCalls: Array<{ prompt: string; resume?: string }> = [];
    await runWithSchemaEmulation(
      req,
      async (prompt, resume): Promise<RunResult> => {
        missingIdCalls.push({ prompt, resume });
        return {
          status: "ok",
          provider: "gemini",
          model: "m",
          text: missingIdCalls.length === 1 ? "bad" : '{"ok": true}',
          tokens: { input: 1, output: 1 },
          durationS: 0.5,
        };
      },
      { supportsResume: true },
    );
    expect(missingIdCalls.map((c) => c.resume)).toEqual(["orig-conv", undefined]);

    const failedRepair = await runWithSchemaEmulation(
      req,
      async (): Promise<RunResult> => ({
        status: "ok",
        provider: "codex",
        model: "m",
        text: "unparseable",
        tokens: { input: 5, output: 2 },
        durationS: 0.5,
      }),
      { supportsResume: false },
    );
    expect(failedRepair.status).toBe("failed");
    expect(failedRepair.tokens).toEqual({ input: 10, output: 4 });
    expect(failedRepair.error).toContain("JSON parse failed after repair retry");
  });
});
