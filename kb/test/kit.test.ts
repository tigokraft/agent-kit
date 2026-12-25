import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const kit = join(import.meta.dir, "../..");
const read = (p: string) => readFileSync(join(kit, p), "utf8");
const frontmatter = (text: string) => Object.fromEntries(text.split("---\n")[1].trim().split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]));

test("install.sh is valid bash and every kit path it references exists", () => {
  expect(spawnSync("bash", ["-n", join(kit, "install.sh")]).status).toBe(0);
  const sh = read("install.sh");
  for (const m of sh.matchAll(/\$KIT\/([\w./-]+\.ts)/g)) expect(existsSync(join(kit, m[1]))).toBe(true);
  expect(sh).toContain('add_hook PreToolUse "Edit|Write|MultiEdit|NotebookEdit|Bash|Agent|SendMessage" hooks/orchestrate-guard.ts');
  expect(sh).toContain('add_hook PostToolUse "Skill" hooks/orchestrate-guard.ts');
  expect(sh).toContain("add_hook SessionEnd \"\" kb/src/hook-session-end.ts");
  expect(sh.trimEnd().endsWith('echo "done."')).toBe(true);
});

test("coder agent frontmatter: Sonnet 5.6, kb tools, no kb_delete", () => {
  const fm = frontmatter(read("agents/coder.md"));
  expect(fm.name).toBe("coder");
  expect(fm.model).toBe("claude-sonnet-5-6");
  expect(fm.tools).toBe("Read, Edit, Write, MultiEdit, Bash, Grep, Glob, mcp__kb__kb_map, mcp__kb__kb_search, mcp__kb__kb_get, mcp__kb__kb_put, mcp__kb__kb_outline, mcp__kb__kb_def, mcp__kb__kb_callers, mcp__kb__kb_feedback");
  expect(fm.description).toStartWith("Implementation-only worker for the orchestrator.");
  const body = read("agents/coder.md");
  expect(body).toContain("kb_outline");
  for (const s of ["STATUS: done | partial | blocked", "SUMMARY:", "FILES:", "QUESTIONS:", "wip/<step>", "Never guess"]) expect(body).toContain(s);
});

test("planner agent: Sonnet 5.6 with the coder's tools", () => {
  const fm = frontmatter(read("agents/planner.md"));
  expect(fm.name).toBe("planner");
  expect(fm.model).toBe("claude-sonnet-5-6");
  expect(fm.tools).toBe(frontmatter(read("agents/coder.md")).tools);
});

test("verifier agent: Sonnet 5.6, no edit tools, no kb write", () => {
  const fm = frontmatter(read("agents/verifier.md"));
  expect(fm.name).toBe("verifier");
  expect(fm.model).toBe("claude-sonnet-5-6");
  expect(fm.tools).toBe("Read, Bash, Grep, Glob, mcp__kb__kb_map, mcp__kb__kb_search, mcp__kb__kb_get, mcp__kb__kb_outline, mcp__kb__kb_def, mcp__kb__kb_callers");
});

test("typist agent: Haiku 5.5, only Read, Edit, Write, Bash", () => {
  const fm = frontmatter(read("agents/typist.md"));
  expect(fm.name).toBe("typist");
  expect(fm.model).toBe("claude-haiku-5-5");
  expect(fm.tools).toBe("Read, Edit, Write, Bash");
});

test("orchestrate skill: provider-neutral, contract briefs, commits and wip rule", () => {
  const text = read("skills/orchestrate/SKILL.md");
  const fm = frontmatter(text);
  expect(fm.name).toBe("orchestrate");
  expect(fm.description).toContain("Use when the user types /orchestrate");
  expect(fm.description).toContain("single provider");
  expect(text).toContain("Also call `kb_stale`;");
  // contract-style brief
  expect(text).toContain("DO NOT LOAD:");
  expect(text).toContain("CHECK: how it is verified");
  expect(text).toContain("COMMITS: repo commit rules, restated");
  expect(text).toMatch(/### 5b\. Commit as work is done[\s\S]*## 6\. Close the loop/);
  expect(text).toContain("Everything is already committed (section 5b)");
  expect(text).toMatch(/Push work to `wip\/<step>` \(wip branches may hold unverified work; main never/);
  // routing is by capability through work-run, never by vendor
  expect(text).toContain("work-run --suggest");
  expect(text).toContain("work-run --detect");
  expect(text).not.toContain("agy-run");
  expect(text).not.toMatch(/at least half/i);
  expect(text).not.toContain("Shell cwd");
});

test("orchestrate-off skill is user-only", () => {
  const fm = frontmatter(read("skills/orchestrate-off/SKILL.md"));
  expect(fm.name).toBe("orchestrate-off");
  expect(fm["disable-model-invocation"]).toBe("true");
});

test("installer wires the steering hook on Read|Grep|Bash and SessionStart compact", () => {
  const sh = read("install.sh");
  expect(sh).toContain('add_hook PreToolUse "Read|Grep|Bash" hooks/kb-steer.ts');
  expect(sh).toContain('add_hook SessionStart "compact" hooks/kb-steer.ts');
  expect(sh).toContain("kb_outline");
});
