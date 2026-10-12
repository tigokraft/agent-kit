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
  expect(sh).toContain('add_hook PreToolUse "Edit|Write|MultiEdit|NotebookEdit|Bash" hooks/orchestrate-guard.ts');
  expect(sh).toContain('add_hook PostToolUse "Skill" hooks/orchestrate-guard.ts');
  expect(sh).toContain("add_hook SessionEnd \"\" kb/src/hook-session-end.ts");
  expect(sh.trimEnd().endsWith('echo "done."')).toBe(true);
});

test("coder agent frontmatter: sonnet, kb tools, no kb_delete", () => {
  const fm = frontmatter(read("agents/coder.md"));
  expect(fm.name).toBe("coder");
  expect(fm.model).toBe("sonnet");
  expect(fm.tools).toBe("Read, Edit, Write, MultiEdit, Bash, Grep, Glob, mcp__kb__kb_map, mcp__kb__kb_search, mcp__kb__kb_get, mcp__kb__kb_put");
  expect(fm.description).toStartWith("Implementation-only worker for the orchestrator.");
  const body = read("agents/coder.md");
  for (const s of ["STATUS: done | partial | blocked", "SUMMARY:", "FILES:", "QUESTIONS:", "wip/<step>", "Never guess"]) expect(body).toContain(s);
});

test("orchestrate skill: v1 frontmatter and the v2 edits plus the wip rule", () => {
  const text = read("skills/orchestrate/SKILL.md");
  const fm = frontmatter(text);
  expect(fm.name).toBe("orchestrate");
  expect(fm.description).toContain("Use when the user types /orchestrate");
  expect(text).toContain("- At start also call `kb_stale`;");
  expect(text).toContain("TEST: exact command(s)\nCOMMITS: granular, one line each, repo commit rules, no co-author\nOUT OF SCOPE");
  expect(text).toMatch(/## 5b\. Commit as work is done[\s\S]*## 6\. Close the loop/);
  expect(text).toContain("Everything is already committed (section 5b); push only when the user (or a recorded standing approval in the KB) allows it.");
  expect(text).not.toContain("Commit only if the user asks.");
  expect(text).toContain("Workers push their commits to a `wip/<step>` branch as they go");
  expect(text).not.toContain("Shell cwd");
});

test("orchestrate-off skill is user-only", () => {
  const fm = frontmatter(read("skills/orchestrate-off/SKILL.md"));
  expect(fm.name).toBe("orchestrate-off");
  expect(fm["disable-model-invocation"]).toBe("true");
});
