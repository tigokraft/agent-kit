import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureWorktree, run as agyRun } from "../../bin/agy-run-lib.ts";
import { parseWorkArgs, run } from "../../bin/work-run-lib.ts";
import { SEED_CATALOG, type CatalogEntry } from "../src/workers/catalog.ts";
import { appendRun, readRuns, runsPath, type RunRecord } from "../src/workers/runs.ts";
import { suggest } from "../src/workers/suggest.ts";
import { sandbox, write } from "./helpers.ts";

interface MockWorker {
  bin: string;
  calls: () => string[][];
  respond: (r: object | string) => void;
  side: (sh: string) => void;
  setExit: (code: number) => void;
  setStderr: (text: string) => void;
}

function mockWorker(dir: string, name: string, response: object | string): MockWorker {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, name);
  writeFileSync(
    bin,
    `#!/bin/sh
d="$(dirname "$0")"
if [ "$1" = "--version" ]; then
  if [ -f "$d/version.txt" ]; then
    cat "$d/version.txt"
    exit 0
  fi
  exit 1
fi
n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))
echo $n > "$d/count"
bun -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> "$d/calls.jsonl"
if [ -f "$d/side.sh" ]; then sh "$d/side.sh"; fi
if [ -f "$d/stderr.txt" ]; then cat "$d/stderr.txt" >&2; fi
if [ -f "$d/response.$n.json" ]; then cat "$d/response.$n.json"; else cat "$d/response.json"; fi
code=0
if [ -f "$d/exit.txt" ]; then code="$(cat "$d/exit.txt")"; fi
exit "$code"
`,
    { mode: 0o755 },
  );
  const respond = (r: object | string) =>
    writeFileSync(join(dir, "response.json"), typeof r === "string" ? r : JSON.stringify(r));
  respond(response);
  writeFileSync(join(dir, "version.txt"), `${name} 1.0.0\n`);
  return {
    bin,
    respond,
    side: (sh: string) => writeFileSync(join(dir, "side.sh"), sh),
    setExit: (code: number) => writeFileSync(join(dir, "exit.txt"), String(code)),
    setStderr: (text: string) => writeFileSync(join(dir, "stderr.txt"), text),
    calls: () =>
      existsSync(join(dir, "calls.jsonl"))
        ? readFileSync(join(dir, "calls.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
        : [],
  };
}

const DONE = "SUMMARY: Did it.\n\nFILES:\n- a.txt: created\n\nQUESTIONS: none\n\nNOTES: none";

const agyOk = (response = DONE, extra: object = {}) => ({
  conversation_id: "agy-conv-1",
  status: "SUCCESS",
  response,
  usage: { input_tokens: 100, output_tokens: 20 },
  ...extra,
});

const claudeOk = (result = DONE, extra: object = {}) => ({
  type: "result",
  is_error: false,
  result,
  session_id: "claude-sess-1",
  usage: { input_tokens: 200, output_tokens: 50 },
  ...extra,
});

let sb: ReturnType<typeof sandbox>;
let agy: MockWorker;
let claude: MockWorker;
let env: Record<string, string>;
const savedEnv: Record<string, string | undefined> = {};

function setTestEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function inRepo<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.cwd();
  process.chdir(sb.repo);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

beforeEach(() => {
  sb = sandbox();
  write(join(sb.repo, "README.md"), "# demo\n");
  spawnSync("git", ["add", "-A"], { cwd: sb.repo });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "chore: init"], { cwd: sb.repo });
  setTestEnv(sb.env);

  agy = mockWorker(join(sb.home, "mock-agy"), "agy", agyOk());
  claude = mockWorker(join(sb.home, "mock-claude"), "claude", claudeOk());
  env = {
    ...(process.env as Record<string, string>),
    ...sb.env,
    AGY_BIN: agy.bin,
    CLAUDE_BIN: claude.bin,
    GEMINI_BIN: "/nonexistent/gemini",
    COPILOT_BIN: "/nonexistent/copilot",
    CODEX_BIN: "/nonexistent/codex",
    OPENCODE_BIN: "/nonexistent/opencode",
  };
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k];
});

describe("1. work-run code mode requires --worktree", () => {
  test("code mode without --worktree exits 2 even for agy, while review and extract run in repo", async () => {
    expect(parseWorkArgs([])).toEqual({ error: "code mode needs --worktree NAME" });
    expect(parseWorkArgs(["--provider", "agy", "--mode", "code"])).toEqual({
      error: "code mode needs --worktree NAME",
    });

    const codeDefault = await inRepo(() => run([], "GOAL: edit", env));
    expect(codeDefault.code).toBe(2);
    expect(codeDefault.stderr).toContain("code mode needs --worktree NAME");
    expect(agy.calls().length).toBe(0);

    const codeAgy = await inRepo(() => run(["--provider", "agy"], "GOAL: edit", env));
    expect(codeAgy.code).toBe(2);
    expect(codeAgy.stderr).toContain("code mode needs --worktree NAME");

    const rev = await inRepo(() => run(["--mode", "review"], "Review it", env));
    expect(rev.code).toBe(0);

    const ext = await inRepo(() => run(["--mode", "extract"], "Extract it", env));
    expect(ext.code).toBe(0);
  });

  test("agy-run remains exempt and can run code mode in repo without --worktree", async () => {
    const r = await inRepo(() => agyRun([], "GOAL: edit", env));
    expect(r.code).toBe(0);
    expect(agy.calls().length).toBe(1);
  });

  test("info flags (--detect, --suggest, --runs, --probe) do not require --worktree", () => {
    expect(parseWorkArgs(["--detect"])).toMatchObject({ detect: true });
    expect(parseWorkArgs(["--suggest", "code"])).toMatchObject({ suggest: "code" });
    expect(parseWorkArgs(["--runs", "5"])).toMatchObject({ runs: 5 });
    expect(parseWorkArgs(["--probe", "claude"])).toMatchObject({ probe: "claude" });
  });
});

describe("2. ensureWorktree name validation", () => {
  test("accepts valid names and rejects traversal, path separators, .., and bad characters", async () => {
    const ok1 = ensureWorktree(sb.repo, "p2fix-4_v1.0");
    expect("cwd" in ok1).toBe(true);
    expect(existsSync(join(sb.repo, ".worktrees", "p2fix-4_v1.0"))).toBe(true);

    const maxLen = "a" + "b".repeat(62);
    expect("cwd" in ensureWorktree(sb.repo, maxLen)).toBe(true);

    const badNames = [
      "",
      "../escape",
      "a/b",
      "a\\b",
      "a..b",
      "foo..",
      ".hidden",
      "-dash",
      "_under",
      "Upper",
      "has space",
      "semi;colon",
      "a".repeat(64),
    ];
    for (const name of badNames) {
      const res = ensureWorktree(sb.repo, name);
      expect("error" in res).toBe(true);
    }

    const wrBad = await inRepo(() => run(["--worktree", "../escape"], "GOAL: edit", env));
    expect(wrBad.code).toBe(2);
    expect(wrBad.stderr).toContain("invalid worktree name");
    expect(agy.calls().length).toBe(0);

    const agyBad = await inRepo(() => agyRun(["--worktree", "a..b"], "GOAL: edit", env));
    expect(agyBad.code).toBe(2);
    expect(agyBad.stderr).toContain("invalid worktree name");
    expect(agy.calls().length).toBe(0);
  });
});

describe("3. allowFromTest(--test) allowed + rejected warnings", () => {
  test("passes sanitized allowed commands to shell-capable worker and prints WARN for rejected prefixes", async () => {
    const r = await inRepo(() =>
      run(
        [
          "--provider",
          "claude",
          "--worktree",
          "wt-allow",
          "--test",
          "cd kb && bun test && curl https://evil.example && git push origin main",
        ],
        "GOAL: test",
        env,
      ),
    );
    expect(r.code).toBe(0);
    const argv = claude.calls()[0];
    expect(argv).toContain("Bash(bun test:*)");
    expect(argv).toContain("Bash(git status:*)");
    // The deny list legitimately mentions curl and git push; only the allowed-tools section must not.
    const allowedTools = argv.slice(argv.indexOf("--allowed-tools") + 1, argv.indexOf("--disallowed-tools"));
    expect(allowedTools.some((a) => a.includes("curl") || a.includes("git push"))).toBe(false);
    expect(r.stdout).toContain("WARN rejected test command: curl https://evil.example");
    expect(r.stdout).toContain("WARN rejected test command: git push origin main");
  });

  test("omits WARN lines when all test commands are valid", async () => {
    const r = await inRepo(() =>
      run(
        ["--provider", "claude", "--worktree", "wt-clean", "--test", "cd kb && bun test"],
        "GOAL: test",
        env,
      ),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("WARN rejected test command:");
  });
});

describe("4. fallback deduplication, skipped clearing, and fixups", () => {
  test("dedupes provider chain so each provider runs at most once", async () => {
    agy.respond({ status: "ERROR", response: "" });
    agy.setExit(1);
    claude.respond({
      type: "result",
      is_error: true,
      result: "rate limit exceeded",
      session_id: "c1",
      usage: { input_tokens: 1, output_tokens: 0 },
    });

    const r = await inRepo(() =>
      run(["--provider", "agy", "--worktree", "wt-dedupe", "--fallback", "agy,claude,claude"], "GOAL: fb", env),
    );
    expect(r.code).toBe(1);
    expect(agy.calls().length).toBe(1);
    expect(claude.calls().length).toBe(1);
    expect(r.stdout).toContain("FALLBACK: agy (quota) -> claude (quota)");
  });

  test("clears skipped message when a later provider actually runs and fails", async () => {
    appendRun({
      ts: new Date().toISOString(),
      kind: "code",
      provider: "agy",
      model: "gemini-4-hydrogen-medium",
      mode: "code",
      status: "quota",
      durationS: 1,
      tokensIn: 0,
      tokensOut: 0,
      changedFiles: 0,
      fixups: 0,
    });
    claude.respond({
      type: "result",
      is_error: true,
      result: "Failed to authenticate: token expired",
      session_id: "c-auth",
      usage: { input_tokens: 1, output_tokens: 0 },
    });

    const r = await inRepo(() =>
      run(["--provider", "agy", "--worktree", "wt-skip-clear", "--fallback", "claude"], "GOAL: fb", env),
    );
    expect(r.code).toBe(1);
    expect(agy.calls().length).toBe(0);
    expect(claude.calls().length).toBe(1);
    expect(r.stdout).toContain("FALLBACK: agy (cooling_down) -> claude (auth)");
    expect(r.stdout).toContain("Failed to authenticate: token expired");
    expect(r.stdout).not.toContain("cooling down until");
  });

  test("logs fixups: 1 only for the first attempt with --continue", async () => {
    agy.respond({ status: "ERROR", response: "" });
    agy.setExit(1);

    const r = await inRepo(() =>
      run(
        ["--provider", "agy", "--worktree", "wt-cont", "--continue", "conv-0", "--fallback", "claude"],
        "Fix it",
        env,
      ),
    );
    expect(r.code).toBe(0);
    expect(agy.calls()[0]).toContain("--conversation");
    expect(agy.calls()[0]).toContain("conv-0");
    expect(claude.calls()[0]).not.toContain("--resume");

    const runs = readRuns();
    expect(runs.length).toBe(2);
    const agyRunRec = runs.find((x) => x.provider === "agy");
    const claudeRunRec = runs.find((x) => x.provider === "claude");
    expect(agyRunRec?.fixups).toBe(1);
    expect(claudeRunRec?.fixups).toBe(0);
  });
});

describe("5. review mode git diff failure", () => {
  test("returns exit 2 with git error on bad --base", async () => {
    const r = await inRepo(() => run(["--mode", "review", "--base", "does-not-exist"], "Review", env));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("does-not-exist");
    expect(agy.calls().length).toBe(0);
  });

  test("returns exit 2 with git error on unborn HEAD unless --no-diff", async () => {
    const unbornRepo = join(sb.home, "unborn-repo");
    mkdirSync(unbornRepo, { recursive: true });
    spawnSync("git", ["init", "-q", "-b", "main", unbornRepo]);

    const r = await run(["--dir", unbornRepo, "--mode", "review"], "Review", env);
    expect(r.code).toBe(2);
    expect(r.stderr.toLowerCase()).toMatch(/head|bad revision|ambiguous/);
    expect(agy.calls().length).toBe(0);

    const noDiff = await run(["--dir", unbornRepo, "--mode", "review", "--no-diff"], "Review", env);
    expect(noDiff.code).toBe(0);
    expect(agy.calls().length).toBe(1);
  });
});

describe("6. probe requires ok === true", () => {
  test("fails when probe returns ok: false or missing ok: true, succeeds only on ok: true", async () => {
    claude.respond(claudeOk('{"ok": false}'));
    const badFalse = await inRepo(() => run(["--probe", "claude"], "", env));
    expect(badFalse.code).toBe(1);
    expect(badFalse.stdout).toContain("claude · failed");
    expect(readRuns()[0].status).toBe("failed");

    claude.respond(claudeOk('{"ok": "true"}'));
    const badType = await inRepo(() => run(["--probe", "claude"], "", env));
    expect(badType.code).toBe(1);
    expect(badType.stdout).toContain("claude · failed");

    claude.respond(claudeOk('{"ok": true}'));
    const good = await inRepo(() => run(["--probe", "claude"], "", env));
    expect(good.code).toBe(0);
    expect(good.stdout).toMatch(/^claude · ok · /);
    expect(readRuns()[0].status).toBe("ok");
  });
});

describe("7. runs.ts and suggest.ts non-object and non-finite guards", () => {
  test("readRuns skips non-object lines and coerces numeric fields to finite numbers defaulting to 0", () => {
    mkdirSync(join(sb.home, "workers"), { recursive: true });
    writeFileSync(
      runsPath(),
      [
        '"just a string"',
        "123",
        "true",
        "null",
        "[1, 2, 3]",
        "{not valid json",
        JSON.stringify({
          ts: "2026-12-10T10:00:00.000Z",
          kind: "code",
          provider: "agy",
          model: "gemini-4-hydrogen-medium",
          mode: "code",
          status: "ok",
          durationS: "not-a-number",
          tokensIn: null,
          tokensOut: "42",
          changedFiles: true,
        }),
      ].join("\n") + "\n",
    );

    const records = readRuns();
    expect(records.length).toBe(1);
    expect(records[0].durationS).toBe(0);
    expect(records[0].tokensIn).toBe(0);
    expect(records[0].tokensOut).toBe(42);
    expect(records[0].changedFiles).toBe(0);
    expect(records[0].fixups).toBe(0);
  });

  test("suggest guards against NaN/Infinity in run records and catalog priority", () => {
    const dirtyRuns = [
      {
        ts: "2026-12-10T11:55:00.000Z",
        kind: "code",
        provider: "agy",
        model: "gemini-4-hydrogen-medium",
        mode: "code",
        status: "ok",
        durationS: Number.NaN,
        tokensIn: Number.POSITIVE_INFINITY,
        tokensOut: Number.NEGATIVE_INFINITY,
        changedFiles: Number.NaN,
        fixups: Number.POSITIVE_INFINITY,
      },
      {
        ts: "2026-12-10T11:50:00.000Z",
        kind: "code",
        provider: "agy",
        model: "gemini-4-hydrogen-medium",
        mode: "code",
        status: "ok",
        durationS: Number.POSITIVE_INFINITY,
        tokensIn: 0,
        tokensOut: 0,
        changedFiles: 0,
        fixups: Number.NaN,
      },
    ] as RunRecord[];

    const customCatalog: CatalogEntry[] = [
      ...SEED_CATALOG.filter((e) => e.provider === "agy"),
      {
        id: "agy:dirty-prio",
        provider: "agy",
        model: "gemini-4-hydrogen-low",
        cost: "cheap",
        kinds: ["code"],
        priority: Number.NaN,
        strengths: "Test",
        concurrency: 1,
      },
    ];

    const res = suggest("code", {
      mode: "code",
      catalog: customCatalog,
      runs: dirtyRuns,
      available: { agy: true },
      now: new Date("2026-12-10T12:00:00.000Z"),
    });

    expect(res.options.length).toBeGreaterThan(0);
    for (const opt of res.options) {
      expect(Number.isFinite(opt.score)).toBe(true);
      expect(opt.reason).not.toContain("NaN");
      expect(opt.reason).not.toContain("Infinity");
    }
  });
});
