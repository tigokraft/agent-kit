import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseWorkArgs, run } from "../../bin/work-run-lib.ts";
import { SEED_CATALOG, catalogPath, loadCatalog } from "../src/workers/catalog.ts";
import { COOLDOWN_MINUTES, appendRun, cooldownUntil, healthOf, readRuns, runsPath, type RunRecord } from "../src/workers/runs.ts";
import { suggest } from "../src/workers/suggest.ts";
import { sandbox, write } from "./helpers.ts";

const script = join(import.meta.dir, "../../bin/work-run.ts");

interface MockWorker {
  bin: string;
  calls: () => string[][];
  respond: (r: object | string) => void;
  side: (sh: string) => void;
  setExit: (code: number) => void;
  setStderr: (text: string) => void;
  setVersion: (version: string | null) => void;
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
    setVersion: (version: string | null) => {
      const p = join(dir, "version.txt");
      if (version === null) {
        if (existsSync(p)) writeFileSync(p, "");
      } else {
        writeFileSync(p, version + "\n");
      }
    },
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
  usage: { input_tokens: 149341, output_tokens: 35697 },
  ...extra,
});

const claudeOk = (result = DONE, extra: object = {}) => ({
  type: "result",
  is_error: false,
  result,
  session_id: "claude-sess-1",
  usage: { input_tokens: 2000, output_tokens: 500 },
  ...extra,
});

let sb: ReturnType<typeof sandbox>;
const savedEnv: Record<string, string | undefined> = {};

function setTestEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  sb = sandbox();
  write(join(sb.repo, "README.md"), "# demo\n");
  spawnSync("git", ["add", "-A"], { cwd: sb.repo });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "chore: init"], { cwd: sb.repo });
  setTestEnv(sb.env);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k];
});

describe("catalog", () => {
  test("seeds KB_HOME/workers/catalog.json when missing and excludes forbidden models", () => {
    expect(existsSync(catalogPath())).toBe(false);
    const { entries, warnings } = loadCatalog();
    expect(warnings).toEqual([]);
    expect(existsSync(catalogPath())).toBe(true);
    expect(entries.length).toBe(SEED_CATALOG.length);
    const ids = entries.map((e) => e.id);
    expect(ids).toContain("agy:gemini-4-hydrogen-medium");
    expect(ids).toContain("claude:sonnet");
    expect(ids.some((id) => id.includes("carbon") || id.includes("gemini-pro-orchestrator"))).toBe(false);
  });

  test("merges repo override .kb/workers.json: replaces, adds, disables, and warns on bad entries", () => {
    loadCatalog();
    write(
      join(sb.repo, ".kb", "workers.json"),
      JSON.stringify([
        { id: "agy:gemini-4-hydrogen-low", disabled: true },
        {
          id: "agy:gemini-4-hydrogen-medium",
          provider: "agy",
          model: "gemini-4-hydrogen-medium",
          effort: "medium",
          cost: "cheap",
          kinds: ["code", "review"],
          priority: 10,
          strengths: "Overridden priority",
          concurrency: 5,
        },
        {
          id: "claude:custom",
          provider: "claude",
          model: "sonnet",
          cost: "medium",
          kinds: ["code"],
          priority: 7,
          strengths: "Repo custom entry",
          concurrency: 1,
        },
        { id: "bad-entry", provider: "agy" },
      ]),
    );

    const { entries, warnings } = loadCatalog(sb.repo);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("bad-entry");
    expect(entries.find((e) => e.id === "agy:gemini-4-hydrogen-low")).toBeUndefined();
    const med = entries.find((e) => e.id === "agy:gemini-4-hydrogen-medium");
    expect(med?.priority).toBe(10);
    expect(med?.concurrency).toBe(5);
    expect(entries.find((e) => e.id === "claude:custom")?.strengths).toBe("Repo custom entry");
  });
});

describe("runs and cooldown", () => {
  const makeRun = (overrides: Partial<RunRecord> = {}): RunRecord => ({
    ts: "2026-12-10T12:00:00.000Z",
    kind: "code",
    provider: "agy",
    model: "gemini-4-hydrogen-medium",
    mode: "code",
    status: "ok",
    durationS: 10,
    tokensIn: 100,
    tokensOut: 50,
    changedFiles: 1,
    fixups: 0,
    ...overrides,
  });

  test("appendRun creates dirs and readRuns returns newest first with limit", () => {
    appendRun(makeRun({ ts: "2026-12-10T10:00:00.000Z", note: "first" }));
    appendRun(makeRun({ ts: "2026-12-10T11:00:00.000Z", note: "second" }));
    appendRun(makeRun({ ts: "2026-12-10T12:00:00.000Z", note: "third" }));

    expect(existsSync(runsPath())).toBe(true);
    expect(readRuns().map((r) => r.note)).toEqual(["third", "second", "first"]);
    expect(readRuns(2).map((r) => r.note)).toEqual(["third", "second"]);
  });

  test("cooldownUntil returns expiry when latest quota run is within COOLDOWN_MINUTES and null after", () => {
    expect(COOLDOWN_MINUTES).toBe(30);
    const quotaTs = new Date("2026-12-10T12:00:00.000Z");
    appendRun(makeRun({ ts: quotaTs.toISOString(), provider: "agy", status: "quota" }));

    const inside = new Date("2026-12-10T12:20:00.000Z");
    const expiry = cooldownUntil("agy", inside);
    expect(expiry?.toISOString()).toBe("2026-12-10T12:30:00.000Z");
    expect(cooldownUntil("claude", inside)).toBeNull();

    const exactExpiry = new Date("2026-12-10T12:30:00.000Z");
    expect(cooldownUntil("agy", exactExpiry)).toBeNull();
  });

  test("healthOf reports unknown, cooling, blocked, and ok after a later ok run", () => {
    const now = new Date("2026-12-10T12:10:00.000Z");
    expect(healthOf("claude", [], now)).toEqual({ state: "unknown" });

    const authRun = makeRun({
      ts: "2026-12-10T12:00:00.000Z",
      provider: "claude",
      model: "sonnet",
      status: "auth",
      note: "Failed to authenticate",
    });
    expect(healthOf("claude", [authRun], now)).toEqual({
      state: "blocked",
      reason: "Failed to authenticate",
    });

    const unavailRun = makeRun({
      ts: "2026-12-10T12:02:00.000Z",
      provider: "gemini",
      model: "gemini-2.5-pro",
      status: "unavailable",
      note: "IneligibleTierError",
    });
    expect(healthOf("gemini", [unavailRun], now)).toEqual({
      state: "blocked",
      reason: "IneligibleTierError",
    });

    const okLater = makeRun({
      ts: "2026-12-10T12:05:00.000Z",
      provider: "claude",
      model: "haiku",
      kind: "probe",
      mode: "extract",
      status: "ok",
    });
    expect(healthOf("claude", [okLater, authRun], now)).toEqual({ state: "ok" });

    const quotaRun = makeRun({
      ts: "2026-12-10T12:00:00.000Z",
      provider: "agy",
      status: "quota",
      note: "rate limited",
    });
    expect(healthOf("agy", [quotaRun], now)).toEqual({
      state: "cooling",
      until: "2026-12-10T12:30:00.000Z",
      reason: "rate limited",
    });
    expect(healthOf("agy", [quotaRun], new Date("2026-12-10T12:30:00.000Z"))).toEqual({
      state: "unknown",
    });
  });
});

describe("suggest", () => {
  const { entries } = (() => ({ entries: SEED_CATALOG }))();

  test("filters unavailable, cooling down, and non-edit providers in code mode", () => {
    const now = new Date("2026-12-10T12:10:00.000Z");
    const quotaRun: RunRecord = {
      ts: "2026-12-10T12:00:00.000Z",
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
    };

    const { options: opts, excluded } = suggest("code", {
      mode: "code",
      catalog: entries,
      runs: [quotaRun],
      available: { agy: true, claude: true, copilot: false },
      now,
    });
    expect(opts.some((o) => o.entry.provider === "agy")).toBe(false);
    expect(opts.some((o) => o.entry.provider === "copilot")).toBe(false);
    expect(opts[0].entry.id).toBe("claude:sonnet");
    expect(excluded).toEqual([
      { provider: "agy", state: "cooling", reason: "until 2026-12-10T12:30:00.000Z" },
    ]);

    // Non-edit custom provider filtered out in code mode, allowed in review mode
    const readOnlyEntry = {
      id: "agy:readonly",
      provider: "agy",
      model: "gemini-4-hydrogen-medium",
      cost: "cheap" as const,
      kinds: ["code", "review"],
      priority: 10,
      strengths: "Test",
      concurrency: 1,
    };
    expect(
      suggest("code", {
        mode: "code",
        catalog: [readOnlyEntry],
        runs: [],
        available: { agy: true },
        now,
      }).options.length,
    ).toBe(1);

    // For test kind, shell-capable claude:sonnet outranks agy when no history
    const { options: testRanked } = suggest("test", {
      mode: "code",
      catalog: entries,
      runs: [],
      available: { agy: true, claude: true },
      now,
    });
    expect(testRanked[0].entry.id).toBe("claude:sonnet");
    expect(testRanked[0].reason).toContain("shell +25");
  });

  test("excludes blocked providers with reason until a later ok run", () => {
    const now = new Date("2026-12-10T12:10:00.000Z");
    const authRun: RunRecord = {
      ts: "2026-12-10T12:00:00.000Z",
      kind: "code",
      provider: "claude",
      model: "sonnet",
      mode: "code",
      status: "auth",
      durationS: 1,
      tokensIn: 0,
      tokensOut: 0,
      changedFiles: 0,
      fixups: 0,
      note: "Failed to authenticate: OAuth expired",
    };

    const blockedRes = suggest("code", {
      mode: "code",
      catalog: entries,
      runs: [authRun],
      available: { agy: true, claude: true },
      now,
    });
    expect(blockedRes.options.some((o) => o.entry.provider === "claude")).toBe(false);
    expect(blockedRes.excluded).toEqual([
      { provider: "claude", state: "blocked", reason: "Failed to authenticate: OAuth expired" },
    ]);

    const okProbe: RunRecord = {
      ...authRun,
      ts: "2026-12-10T12:05:00.000Z",
      kind: "probe",
      model: "haiku",
      mode: "extract",
      status: "ok",
      note: undefined,
    };
    const unblockedRes = suggest("code", {
      mode: "code",
      catalog: entries,
      runs: [okProbe, authRun],
      available: { agy: true, claude: true },
      now,
    });
    expect(unblockedRes.options.some((o) => o.entry.provider === "claude")).toBe(true);
    expect(unblockedRes.excluded).toEqual([]);
  });

  test("history changes ranking order", () => {
    const now = new Date("2026-12-10T12:00:00.000Z");
    const runs: RunRecord[] = [
      {
        ts: "2026-12-10T11:50:00.000Z",
        kind: "code",
        provider: "agy",
        model: "gemini-4-hydrogen-medium",
        mode: "code",
        status: "failed",
        durationS: 600,
        tokensIn: 100,
        tokensOut: 10,
        changedFiles: 0,
        fixups: 2,
      },
      {
        ts: "2026-12-10T11:55:00.000Z",
        kind: "code",
        provider: "agy",
        model: "gemini-4-hydrogen-high",
        mode: "code",
        status: "ok",
        durationS: 60,
        tokensIn: 100,
        tokensOut: 50,
        changedFiles: 2,
        fixups: 0,
      },
    ];

    const { options: withoutHistory } = suggest("code", {
      mode: "code",
      catalog: entries,
      runs: [],
      available: { agy: true, claude: false },
      now,
    });
    expect(withoutHistory[0].entry.id).toBe("agy:gemini-4-hydrogen-medium");

    const { options: withHistory } = suggest("code", {
      mode: "code",
      catalog: entries,
      runs,
      available: { agy: true, claude: false },
      now,
    });
    expect(withHistory[0].entry.id).toBe("agy:gemini-4-hydrogen-high");
    expect(withHistory[0].reason).toContain("rate +30 (1/1)");
    expect(withHistory[1].entry.id).toBe("agy:gemini-4-hydrogen-medium");
    expect(withHistory[1].reason).toContain("rate +0 (0/1)");
  });
});

describe("work-run CLI logic", () => {
  let agy: MockWorker;
  let claude: MockWorker;
  let env: Record<string, string>;

  beforeEach(() => {
    agy = mockWorker(join(sb.home, "mock-agy"), "agy", agyOk());
    claude = mockWorker(join(sb.home, "mock-claude"), "claude", claudeOk());
    env = {
      ...(process.env as Record<string, string>),
      ...sb.env,
      AGY_BIN: agy.bin,
      CLAUDE_BIN: claude.bin,
    };
  });

  const inRepo = async <T>(fn: () => Promise<T>) => {
    const prev = process.cwd();
    process.chdir(sb.repo);
    try {
      return await fn();
    } finally {
      process.chdir(prev);
    }
  };

  test("--step saves brief.md and report.md under .orchestrate/<step> and git-ignores them", async () => {
    agy.respond(agyOk(DONE));
    const r = await inRepo(() => run(["--worktree", "wt-step", "--step", "s1"], "GOAL: keep me", env));
    expect(r.code).toBe(0);
    const dir = join(sb.repo, ".orchestrate", "s1");
    expect(readFileSync(join(dir, "brief.md"), "utf8")).toBe("GOAL: keep me\n");
    const report = readFileSync(join(dir, "report.md"), "utf8");
    expect(report).toContain("# step s1: exit 0");
    expect(report).toContain("CONVERSATION: agy-conv-1");
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: sb.repo, encoding: "utf8" }).stdout;
    expect(status).not.toContain(".orchestrate");
  });

  test("--check writes a verdict and --steps lists state from files", async () => {
    agy.respond(agyOk(DONE));
    await inRepo(() => run(["--worktree", "wt-chk", "--step", "s2"], "GOAL: x", env));
    expect((await inRepo(() => run(["--steps"], "", env))).stdout).toContain("s2 · brief · exit 0 · check: unchecked");
    const bad = await inRepo(() => run(["--check", "s2"], "looks fine", env));
    expect(bad.code).toBe(2);
    const ok = await inRepo(() => run(["--check", "s2"], "fail: tests red", env));
    expect(ok.code).toBe(0);
    expect(readFileSync(join(sb.repo, ".orchestrate", "s2", "check.md"), "utf8")).toBe("fail: tests red\n");
    expect((await inRepo(() => run(["--steps"], "", env))).stdout).toContain("check: fail: tests red");
    expect((await inRepo(() => run(["--check", "nope"], "pass", env))).code).toBe(2);
  });

  test("--step rejects a path-like name", async () => {
    const r = await inRepo(() => run(["--worktree", "w", "--step", "../x"], "GOAL: x", env));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("invalid --step");
  });

  test("code run prints STATUS with provider/model, CHANGED, cleaned response, and logs RunRecord", async () => {
    agy.respond(agyOk("See [README.md](file:///tmp/README.md)\n\n" + DONE));
    agy.side(`echo "line" >> README.md\nprintf 'a\\nb\\n' > new.txt`);

    const r = await inRepo(() => run(["--worktree", "wt-code"], "GOAL: edit", env));
    expect(r.code).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toMatch(
      /^STATUS: ok · code · agy\/gemini-4-hydrogen-medium · \d+s · tokens in 149341 out 35697$/,
    );
    expect(lines[1]).toBe(
      "CONVERSATION: agy-conv-1  (follow-up: work-run --provider agy --continue agy-conv-1 --worktree wt-code)",
    );
    expect(lines[2]).toBe("WORKTREE: .worktrees/wt-code (branch work/wt-code)");
    expect(lines[3]).toBe("CHANGED (2):");
    expect(r.stdout).toContain("new.txt (new, 2 lines)");
    expect(r.stdout).toContain("See README.md");
    expect(r.stdout).not.toContain("file://");

    const runs = readRuns();
    expect(runs.length).toBe(1);
    expect(runs[0]).toMatchObject({
      kind: "code",
      provider: "agy",
      model: "gemini-4-hydrogen-medium",
      mode: "code",
      status: "ok",
      tokensIn: 149341,
      tokensOut: 35697,
      changedFiles: 2,
      fixups: 0,
    });
  });

  test("--continue sets fixups = 1 and --test passes allowlist to shell-capable claude", async () => {
    const r = await inRepo(() =>
      run(["--provider", "claude", "--worktree", "wt-cont", "--continue", "sess-0", "--test", "cd kb && bun test"], "Fix tests", env),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toStartWith("STATUS: ok · code · claude/claude-sonnet-5-6 ·");
    const argv = claude.calls()[0];
    expect(argv).toContain("Bash(bun test:*)");
    expect(argv).toContain("Bash(git status:*)");
    expect(argv).toContain("--resume");
    expect(readRuns()[0].fixups).toBe(1);
  });

  test("--fallback switches from quota failure to next provider and logs both attempts", async () => {
    agy.respond({ status: "ERROR", response: "" });
    agy.setExit(1);
    claude.side(`echo "fixed" > fallback.txt`);

    const r = await inRepo(() => run(["--worktree", "wt-fb", "--fallback", "claude"], "GOAL: fallback", env));
    expect(r.code).toBe(0);
    expect(r.stdout).toStartWith("STATUS: ok · code · claude/claude-sonnet-5-6 ·");
    expect(r.stdout).toContain("FALLBACK: agy (quota) -> claude (ok)");
    expect(r.stdout).toContain("fallback.txt (new, 1 lines)");

    const runs = readRuns();
    expect(runs.length).toBe(2);
    expect(runs[1]).toMatchObject({ provider: "agy", status: "quota" });
    expect(runs[0]).toMatchObject({ provider: "claude", status: "ok", changedFiles: 1 });
  });

  test("cool-down refuses with exit 3 and expiry unless --force is passed", async () => {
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

    const refused = await inRepo(() => run(["--worktree", "wt-cool"], "GOAL: x", env));
    expect(refused.code).toBe(3);
    expect(refused.stdout).toContain("cooling down until");
    expect(agy.calls().length).toBe(0);

    const forced = await inRepo(() => run(["--worktree", "wt-cool", "--force"], "GOAL: x", env));
    expect(forced.code).toBe(0);
    expect(agy.calls().length).toBe(1);
  });

  test("--detect, --suggest, and --runs output expected reports", async () => {
    const det = await inRepo(() => run(["--detect"], "", env));
    expect(det.code).toBe(0);
    expect(det.stdout).toContain("agy: available (agy 1.0.0) · enables: agy:gemini-4-hydrogen-low");
    expect(det.stdout).toContain("claude: available (claude 1.0.0) · enables: claude:haiku");

    const sug = await inRepo(() => run(["--suggest", "code"], "", env));
    expect(sug.code).toBe(0);
    expect(sug.stdout).toContain("ID");
    expect(sug.stdout).toContain("SCORE");
    expect(sug.stdout).toContain("REASON");
    expect(sug.stdout).toContain("agy:gemini-4-hydrogen-medium");

    await inRepo(() => run(["--worktree", "wt-log"], "GOAL: log one", env));
    const list = await inRepo(() => run(["--runs", "5"], "", env));
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("agy/gemini-4-hydrogen-medium");
    expect(list.stdout).toContain("tokens in 149341 out 35697");
  });

  test("auth run blocks provider in work-run (exit 3), --suggest, and --detect; --force and later ok unblock", async () => {
    claude.respond({
      type: "result",
      is_error: true,
      result: "Failed to authenticate: OAuth token expired",
      session_id: "claude-auth-err",
      usage: { input_tokens: 10, output_tokens: 0 },
    });

    const first = await inRepo(() => run(["--provider", "claude", "--worktree", "wt-auth"], "GOAL: edit", env));
    expect(first.code).toBe(1);
    expect(claude.calls().length).toBe(1);
    expect(readRuns()[0]).toMatchObject({
      provider: "claude",
      status: "auth",
      note: "Failed to authenticate: OAuth token expired",
    });

    const det = await inRepo(() => run(["--detect"], "", env));
    expect(det.code).toBe(0);
    expect(det.stdout).toContain("claude: available (claude 1.0.0)");
    expect(det.stdout).toContain("health: blocked (Failed to authenticate: OAuth token expired)");

    const sug = await inRepo(() => run(["--suggest", "code"], "", env));
    expect(sug.code).toBe(0);
    expect(sug.stdout).not.toContain("claude:sonnet");
    expect(sug.stdout).toContain("excluded: claude (blocked: Failed to authenticate: OAuth token expired)");

    const refused = await inRepo(() => run(["--provider", "claude", "--worktree", "wt-auth"], "GOAL: again", env));
    expect(refused.code).toBe(3);
    expect(refused.stdout).toContain("blocked");
    expect(refused.stdout).toContain("Failed to authenticate: OAuth token expired");
    expect(claude.calls().length).toBe(1);

    claude.respond(claudeOk());
    const forced = await inRepo(() => run(["--provider", "claude", "--worktree", "wt-auth", "--force"], "GOAL: forced", env));
    expect(forced.code).toBe(0);
    expect(claude.calls().length).toBe(2);

    const sugAfter = await inRepo(() => run(["--suggest", "code"], "", env));
    expect(sugAfter.stdout).toContain("claude:sonnet");
    expect(sugAfter.stdout).not.toContain("excluded:");
  });

  test("--fallback skips blocked and cooling providers", async () => {
    appendRun({
      ts: new Date().toISOString(),
      kind: "code",
      provider: "agy",
      model: "gemini-4-hydrogen-medium",
      mode: "code",
      status: "auth",
      durationS: 1,
      tokensIn: 0,
      tokensOut: 0,
      changedFiles: 0,
      fixups: 0,
      note: "agy login expired",
    });
    claude.side(`echo "ok" > fb.txt`);

    const r = await inRepo(() => run(["--provider", "agy", "--worktree", "wt-skip", "--fallback", "claude"], "GOAL: fallback", env));
    expect(r.code).toBe(0);
    expect(agy.calls().length).toBe(0);
    expect(claude.calls().length).toBe(1);
    expect(r.stdout).toContain("FALLBACK: agy (blocked) -> claude (ok)");

    appendRun({
      ts: new Date().toISOString(),
      kind: "code",
      provider: "claude",
      model: "sonnet",
      mode: "code",
      status: "quota",
      durationS: 1,
      tokensIn: 0,
      tokensOut: 0,
      changedFiles: 0,
      fixups: 0,
    });

    const allSkipped = await inRepo(() => run(["--provider", "agy", "--worktree", "wt-skip", "--fallback", "claude"], "GOAL: none", env));
    expect(allSkipped.code).toBe(3);
    expect(agy.calls().length).toBe(0);
    expect(claude.calls().length).toBe(1);
    expect(allSkipped.stdout).toContain("FALLBACK: agy (blocked) -> claude (cooling_down)");
  });

  test("--probe logs RunRecord with kind probe and unblocks a blocked provider", async () => {
    const isolatedEnv = {
      ...env,
      GEMINI_BIN: "/nonexistent/gemini",
      COPILOT_BIN: "/nonexistent/copilot",
      CODEX_BIN: "/nonexistent/codex",
      OPENCODE_BIN: "/nonexistent/opencode",
    };

    appendRun({
      ts: new Date().toISOString(),
      kind: "code",
      provider: "claude",
      model: "sonnet",
      mode: "code",
      status: "auth",
      durationS: 1,
      tokensIn: 0,
      tokensOut: 0,
      changedFiles: 0,
      fixups: 0,
      note: "OAuth expired",
    });

    claude.respond(claudeOk('{"ok": true}'));
    const one = await inRepo(() => run(["--probe", "claude"], "", isolatedEnv));
    expect(one.code).toBe(0);
    expect(one.stdout).toMatch(/^claude · ok · \d+(?:\.\d+)?s$/);
    const argv = claude.calls()[0];
    expect(argv).toContain("--effort");
    expect(argv).toContain("low");
    expect(argv).toContain("--json-schema");
    expect(readRuns()[0]).toMatchObject({
      kind: "probe",
      provider: "claude",
      mode: "extract",
      effort: "low",
      status: "ok",
    });

    claude.respond(claudeOk());
    const afterProbe = await inRepo(() => run(["--provider", "claude", "--worktree", "wt-probe"], "GOAL: after probe", isolatedEnv));
    expect(afterProbe.code).toBe(0);

    agy.respond(agyOk('{"ok": true}'));
    claude.respond({
      type: "result",
      is_error: true,
      result: "Failed to authenticate",
      session_id: "s2",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    const all = await inRepo(() => run(["--probe"], "", isolatedEnv));
    expect(all.code).toBe(0);
    expect(all.stdout).toContain("agy · ok ·");
    expect(all.stdout).toContain("claude · auth ·");
    expect(all.stdout).toContain("Failed to authenticate");
  });

  test("parseWorkArgs and usage errors return exit 2", async () => {
    expect(parseWorkArgs(["--bogus"])).toHaveProperty("error");
    expect(parseWorkArgs(["--mode", "invalid"])).toHaveProperty("error");
    expect(parseWorkArgs(["--runs", "0"])).toHaveProperty("error");
    expect(parseWorkArgs(["--probe"])).toMatchObject({ probe: true });
    expect(parseWorkArgs(["--probe", "claude"])).toMatchObject({ probe: "claude" });
    expect(parseWorkArgs(["--probe", "bogus"])).toHaveProperty("error");
    expect(parseWorkArgs(["--probe", "--detect"])).toHaveProperty("error");
    expect((await inRepo(() => run([], "", env))).code).toBe(2);
    expect((await run(["--dir", "/"], "x", env)).code).toBe(2);
  });
});

describe("work-run executable", () => {
  test("--help exits 2 and --detect / stdin brief execute", () => {
    const help = spawnSync("bun", [script, "--help"], { encoding: "utf8", input: "" });
    expect(help.status).toBe(2);
    expect(help.stdout).toContain("work-run --suggest KIND");

    const agy = mockWorker(join(sb.home, "exec-agy"), "agy", agyOk());
    const claude = mockWorker(join(sb.home, "exec-claude"), "claude", claudeOk());
    const env = { ...process.env, ...sb.env, AGY_BIN: agy.bin, CLAUDE_BIN: claude.bin };

    const det = spawnSync("bun", [script, "--detect"], { cwd: sb.repo, encoding: "utf8", env });
    expect(det.status).toBe(0);
    expect(det.stdout).toContain("agy: available");

    const ok = spawnSync("bun", [script, "--worktree", "wt-exec"], { cwd: sb.repo, encoding: "utf8", input: "GOAL: x\n", env });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toStartWith("STATUS: ok · code · agy/gemini-4-hydrogen-medium");
  });
});
