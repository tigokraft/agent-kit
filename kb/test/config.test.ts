import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configPath, defaultFallback, defaultProvider, loadConfig, repoConfigPath, resolveChain } from "../src/workers/config.ts";
import { sandbox, write } from "./helpers.ts";

const BINS = ["AGY_BIN", "CLAUDE_BIN", "COPILOT_BIN", "GEMINI_BIN", "CODEX_BIN", "OPENCODE_BIN"];
const saved: Record<string, string | undefined> = {};
let sb: ReturnType<typeof sandbox>;

/** Make exactly `present` installed: each *_BIN points at a real executable or a missing path. */
function install(present: string[]): void {
  for (const v of BINS) {
    const name = v.replace("_BIN", "").toLowerCase();
    const p = join(sb.home, "bin", name);
    if (present.includes(name)) {
      write(p, "#!/bin/sh\nexit 0\n");
      chmodSync(p, 0o755);
    }
    process.env[v] = p;
  }
}

beforeEach(() => {
  sb = sandbox();
  for (const k of ["KB_HOME", "KB_GLOBAL_DIR", ...BINS]) saved[k] = process.env[k];
  Object.assign(process.env, sb.env);
  mkdirSync(join(sb.home, "bin"), { recursive: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("worker config", () => {
  test("no config: first installed provider, any vendor", () => {
    install(["copilot"]);
    expect(defaultProvider()).toBe("copilot");
    install(["claude"]);
    expect(defaultProvider()).toBe("claude");
    expect(resolveChain(undefined)).toEqual(["claude"]);
  });

  test("no provider installed: clear error", () => {
    install([]);
    expect(() => defaultProvider()).toThrow(/no worker provider is available/);
  });

  test("explicit chain always wins", () => {
    install(["claude"]);
    expect(resolveChain(["gemini", "codex"])).toEqual(["gemini", "codex"]);
  });

  test("config default, fallback and enabled", () => {
    install(["agy", "claude", "copilot"]);
    write(configPath(), JSON.stringify({ enabled: ["claude", "copilot"], default: "copilot", fallback: ["claude", "agy", "copilot"] }));
    expect(defaultProvider()).toBe("copilot");
    expect(defaultFallback("copilot")).toEqual(["claude"]); // agy not enabled, primary dropped
    expect(resolveChain(undefined)).toEqual(["copilot", "claude"]);
  });

  test("enabled list skips an installed but disabled provider", () => {
    install(["agy", "claude"]);
    write(configPath(), JSON.stringify({ enabled: ["claude"] }));
    expect(defaultProvider()).toBe("claude");
  });

  test("repo override beats global; bad values warn", () => {
    install(["agy", "claude"]);
    write(configPath(), JSON.stringify({ default: "agy" }));
    write(repoConfigPath(sb.repo), JSON.stringify({ default: "claude", fallback: ["nope"] }));
    expect(defaultProvider(sb.repo)).toBe("claude");
    const { warnings } = loadConfig(sb.repo);
    expect(warnings.join("\n")).toContain("unknown provider(s)");
  });

  test("invalid JSON is a warning, not a crash", () => {
    install(["claude"]);
    write(configPath(), "{nope");
    expect(loadConfig().warnings[0]).toContain("invalid JSON");
    expect(defaultProvider()).toBe("claude");
  });
});

describe("work-run provider default", () => {
  test("no --provider and nothing installed: usage error, nothing hard-coded", async () => {
    const { parseWorkArgs, run } = await import("../../bin/work-run-lib.ts");
    expect((parseWorkArgs(["--worktree", "w"]) as { provider: string }).provider).toBe("");
    install([]);
    const prev = process.cwd();
    process.chdir(sb.repo);
    try {
      const r = await run(["--worktree", "w"], "GOAL: x", { ...process.env });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("no worker provider is available");
    } finally {
      process.chdir(prev);
    }
  });
});

describe("catalog backfill", () => {
  test("a catalog seeded before a provider existed gains that provider's entries; disabled ones stay out", async () => {
    const { catalogPath, loadCatalog, SEED_CATALOG } = await import("../src/workers/catalog.ts");
    const old = SEED_CATALOG.filter((e) => e.provider === "claude" || e.provider === "copilot");
    write(catalogPath(), JSON.stringify([...old, { id: "agy:gemini-4-hydrogen-medium", disabled: true }]));
    const ids = loadCatalog().entries.map((e) => e.id);
    expect(ids).toContain("gemini:default"); // new provider, backfilled
    expect(ids).toContain("codex:default");
    expect(ids.some((i) => i.startsWith("agy:"))).toBe(false); // mentioned (disabled): not resurrected
    expect(ids.filter((i) => i === "claude:sonnet")).toHaveLength(1);
  });
});

describe("provider classification", () => {
  test("copilot usage stats (premiumRequests) are not a quota message", async () => {
    const { classifyStatus } = await import("../src/workers/providers/shared.ts");
    expect(classifyStatus('{"usage":{"premiumRequests":0}} Execution failed')).toBe("failed");
    expect(classifyStatus("premium request limit reached")).toBe("quota");
  });

  test("copilot auto model gets no reasoning effort flag", async () => {
    const { buildCopilotArgs } = await import("../src/workers/providers/copilot.ts");
    const req = { prompt: "x", mode: "review" as const, cwd: ".", effort: "low" as const };
    expect(buildCopilotArgs(req, "auto")).not.toContain("--reasoning-effort");
    expect(buildCopilotArgs(req, "gpt-custom")).toContain("--reasoning-effort");
  });
});

describe("cool-down", () => {
  test("a later ok run clears a quota cool-down", async () => {
    const { healthOf } = await import("../src/workers/runs.ts");
    const base = { kind: "probe", provider: "copilot", model: "m", mode: "extract", durationS: 1, tokensIn: 0, tokensOut: 0, changedFiles: 0, fixups: 0 } as const;
    const now = new Date("2026-12-11T10:00:00Z");
    const quota = { ...base, ts: "2026-12-11T09:50:00Z", status: "quota" as const };
    const ok = { ...base, ts: "2026-12-11T09:55:00Z", status: "ok" as const };
    expect(healthOf("copilot", [quota], now).state).toBe("cooling");
    expect(healthOf("copilot", [quota, ok], now).state).toBe("ok");
  });
});

describe("copilot tool errors", () => {
  test("a failed tool call does not fail the run when the agent still answers", async () => {
    const { copilotProvider } = await import("../src/workers/providers/copilot.ts");
    const stream = [
      { type: "session.start", data: { sessionId: "s1" } },
      { type: "tool.execution_complete", data: { success: false, error: { message: "Path does not exist" } } },
      { type: "assistant.message", data: { content: "final answer" } },
      { type: "result", sessionId: "s1", exitCode: 0 },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    const bin = join(sb.home, "bin", "copilot");
    const resp = join(sb.home, "resp.jsonl");
    write(resp, stream + "\n");
    write(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0; exit 0; fi\ncat "${resp}"\n`);
    chmodSync(bin, 0o755);
    process.env.COPILOT_BIN = bin;
    const r = await copilotProvider.run({ prompt: "p", mode: "review", cwd: sb.repo });
    expect(r.status).toBe("ok");
    expect(r.text).toBe("final answer");
  });
});
