import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DENY_EDIT, DENY_SHELL, bashWritesFiles, denyOutput, handle, isOn, isTempTarget, splitHeredocs, type HookInput } from "../../hooks/orchestrate-guard.ts";
import { tmp } from "./helpers.ts";

const guard = join(import.meta.dir, "../../hooks/orchestrate-guard.ts");
let dir: string;
beforeEach(() => {
  dir = tmp("guard-");
});

const S = "11111111-2222-3333-4444-555555555555";
const pre = (tool_name: string, tool_input: object, extra: Partial<HookInput> = {}): HookInput => ({
  hook_event_name: "PreToolUse",
  session_id: S,
  tool_name,
  tool_input: tool_input as Record<string, unknown>,
  ...extra,
});
const turnOn = () => handle({ hook_event_name: "PostToolUse", session_id: S, tool_name: "Skill", tool_input: { skill: "orchestrate" } }, dir);

describe("mode switching", () => {
  test("off by default: nothing is denied", () => {
    expect(handle(pre("Write", { file_path: "/x" }), dir)).toBeNull();
    expect(handle(pre("Bash", { command: "rm -rf x" }), dir)).toBeNull();
  });

  test("the orchestrate Skill (PostToolUse) switches the session on and stores an ISO timestamp", () => {
    turnOn();
    expect(isOn(S, dir)).toBe(true);
    expect(readFileSync(join(dir, S), "utf8")).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(isOn("another-session", dir)).toBe(false);
  });

  test("other skills, other tools and subagent calls do not switch it on", () => {
    handle({ hook_event_name: "PostToolUse", session_id: S, tool_name: "Skill", tool_input: { skill: "orchestrate-off" } }, dir);
    handle({ hook_event_name: "PostToolUse", session_id: S, tool_name: "Bash", tool_input: { skill: "orchestrate" } }, dir);
    handle({ hook_event_name: "PostToolUse", session_id: S, agent_id: "a1", tool_name: "Skill", tool_input: { skill: "orchestrate" } }, dir);
    expect(isOn(S, dir)).toBe(false);
    handle({ hook_event_name: "PostToolUse", session_id: S, tool_name: "Skill", tool_input: { skill: "/orchestrate" } }, dir);
    expect(isOn(S, dir)).toBe(true);
  });

  test("a typed /orchestrate (UserPromptSubmit) switches it on; /orchestrate-off and look-alikes do not", () => {
    const submit = (prompt: string) => handle({ hook_event_name: "UserPromptSubmit", session_id: S, prompt }, dir);
    for (const p of ["/orchestrate-off", "/orchestrates", "/orchestrate-offline", "please /orchestrate", "hello", "/orch"]) {
      submit(p);
      expect([p, isOn(S, dir)]).toEqual([p, false]);
    }
    submit("/orchestrate");
    expect(isOn(S, dir)).toBe(true);
    submit("/orchestrate-off");
    expect(isOn(S, dir)).toBe(false);
    submit("  /orchestrate build the thing");
    expect(isOn(S, dir)).toBe(true);
    expect(readFileSync(join(dir, S), "utf8")).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  test("the Skill PostToolUse path still switches it on", () => {
    expect(isOn(S, dir)).toBe(false);
    turnOn();
    expect(isOn(S, dir)).toBe(true);
  });

  test("/orchestrate-off (UserPromptSubmit) switches it off; other prompts do not", () => {
    turnOn();
    handle({ hook_event_name: "UserPromptSubmit", session_id: S, prompt: "please /orchestrate-off" }, dir);
    expect(isOn(S, dir)).toBe(true);
    handle({ hook_event_name: "UserPromptSubmit", session_id: S, prompt: "hello" }, dir);
    expect(isOn(S, dir)).toBe(true);
    handle({ hook_event_name: "UserPromptSubmit", session_id: S, prompt: "  /orchestrate-off" }, dir);
    expect(isOn(S, dir)).toBe(false);
    expect(existsSync(join(dir, S))).toBe(false);
  });

  test("unsafe session ids never touch the filesystem", () => {
    handle({ hook_event_name: "PostToolUse", session_id: "../evil", tool_name: "Skill", tool_input: { skill: "orchestrate" } }, dir);
    expect(isOn("../evil", dir)).toBe(false);
  });
});

describe("PreToolUse in the main session", () => {
  beforeEach(turnOn);

  test("denies Edit, Write, MultiEdit and NotebookEdit", () => {
    for (const t of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) expect(handle(pre(t, { file_path: "/p/a.ts" }), dir)).toBe(DENY_EDIT);
  });

  test("allows reads and other tools", () => {
    for (const t of ["Read", "Grep", "Glob", "Agent", "Skill"]) expect(handle(pre(t, {}), dir)).toBeNull();
  });

  test("subagents (agent_id present) are unaffected", () => {
    expect(handle(pre("Write", { file_path: "/p/a.ts" }, { agent_id: "agent-1", agent_type: "coder" }), dir)).toBeNull();
    expect(handle(pre("Bash", { command: "echo x > f" }, { agent_id: "agent-1" }), dir)).toBeNull();
  });

  test("turning the mode off lifts the denial", () => {
    handle({ hook_event_name: "UserPromptSubmit", session_id: S, prompt: "/orchestrate-off" }, dir);
    expect(handle(pre("Write", { file_path: "/p/a.ts" }), dir)).toBeNull();
  });

  test("Bash writes to temp or the scratchpad pass, project writes are denied", () => {
    expect(handle(pre("Bash", { command: "echo hi > /tmp/brief.md" }), dir)).toBeNull();
    expect(handle(pre("Bash", { command: "echo hi > /work/sp/brief.md" }), dir)).toBe(DENY_SHELL);
    expect(handle({ ...pre("Bash", { command: "echo hi > /work/sp/brief.md" }), scratchpad_dir: "/work/sp" }, dir)).toBeNull();
    expect(handle({ ...pre("Bash", { command: "echo hi > /work/sp/a && echo x > src/b" }), scratchpad_dir: "/work/sp" }, dir)).toBe(DENY_SHELL);
    expect(handle(pre("Write", { file_path: "/tmp/x" }), dir)).toBe(DENY_EDIT); // the Write tool stays denied
  });

  test("Bash writes are denied, reads are not", () => {
    expect(handle(pre("Bash", { command: "echo hi > notes.txt" }), dir)).toBe(DENY_SHELL);
    expect(handle(pre("Bash", { command: "git status --short" }), dir)).toBeNull();
  });
});

describe("bashWritesFiles", () => {
  const denied = [
    "echo hi > f.txt",
    "echo hi>f.txt",
    "cat a >> b",
    "cat <<EOF > f\nx\nEOF",
    "ls &> out.log",
    "printf x >| f",
    "cargo test 2> errors.log",
    "rm -rf build",
    "cd x && touch y",
    "mv a b",
    "cp a b",
    "mkdir -p src/new",
    "ln -s a b",
    "echo a | tee b",
    "sed -i '' 's/a/b/' f",
    "sed -i.bak s/a/b/ f",
    "perl -pi -e 's/a/b/' f",
    "git apply p.diff",
    "git -C server am < p.mbox",
    "git checkout -- src/a.ts",
    "git restore src/a.ts",
    "find . -name '*.orig' -delete",
    "find . -name x -exec rm {} \;",
    `python3 -c "open('x','w').write('1')"`,
    `python -c "from pathlib import Path; Path('x').write_text('1')"`,
    `node -e "require('fs').writeFileSync('x','1')"`,
    `bun -e 'await Bun.write("x","1")'`,
    "python3 - <<'EOF'\nopen('a','w').write('x')\nEOF",
    "bash -c 'echo hi > f'",
    "dd if=/dev/zero of=file bs=1 count=1",
    "curl -o out.bin https://example.com",
    "FOO=1 sudo rm x",
    "if true; then rm x; fi",
    "ls | xargs rm",
  ];
  const allowed = [
    "git status --short",
    "git commit -m \"feat(x): y\"",
    "git add -A && git commit -m 'fix: z'",
    "git -C server merge --ff-only worktree-agent-1",
    "git diff --stat | head -20",
    "git log --oneline > /dev/null",
    "kb get decision-x | head",
    "cargo test 2>&1 | tail -5",
    "ls >/dev/null 2>&1",
    "ls 2>/dev/null",
    "echo done >&2",
    "echo \"a > b\"",
    "echo 'x > y'",
    "grep -n 'a>b' src/f.ts",
    "awk '$1 > 5' data.txt",
    "bun test",
    "cat file.txt",
    "ls -la && pwd",
    "tee",
    "sed -n '1,5p' f",
    "python3 -c \"print(open('x').read())\"",
    "python3 - <<'EOF'\nprint(1)\nEOF",
    "node -e \"console.log(1)\"",
    "curl -s https://example.com | head",
    "diff <(sort a) <(sort b)",
    "[ -f x ] && echo yes",
    "wc -l < file",
  ];
  for (const c of denied) test(`denies: ${c.split("\n")[0]}`, () => expect(bashWritesFiles(c)).toBe(true));
  for (const c of allowed) test(`allows: ${c.split("\n")[0]}`, () => expect(bashWritesFiles(c)).toBe(false));

  test("writes under temp locations are allowed", () => {
    const ok = [
      "echo hi > /tmp/x.txt",
      "echo hi >> /private/tmp/x.txt 2>&1",
      "echo hi > /private/tmp/claude-501/-Users-exxo-proj/abc-123/scratchpad/brief.md",
      "cat <<'EOF' > /tmp/brief.md\nGOAL: a -> b\nEOF",
      "echo hi > $TMPDIR/x",
      "echo hi > ${TMPDIR}/sub/x",
      "echo hi > \"$TMPDIR/x\"",
      "kb get x | tee /tmp/out.txt",
      "kb get x | tee -a /tmp/a /private/tmp/b",
      "rm -rf /tmp/build",
      "mkdir -p /tmp/a/b && touch /tmp/a/b/c",
      "cp src/a.ts /tmp/a.ts",
      "cp -R src /private/tmp/copy",
      "mv /tmp/a /tmp/b",
      "sed -i '' 's/a/b/' /tmp/f",
      "sed -i -e 's/a/b/' /tmp/f",
      "curl -s -o /tmp/x https://example.com",
      "find /tmp/scratch -name '*.o' -delete",
      "git -C /tmp/clone apply p.diff",
      "ls > /dev/null && echo done > /tmp/done",
    ];
    for (const c of ok) expect([c, bashWritesFiles(c)]).toEqual([c, false]);
  });

  test("project files stay blocked, also in mixed commands", () => {
    const bad = [
      "echo hi > /tmp/../etc/x",
      "echo hi > /tmpfoo/x",
      "echo hi > /tmp",
      "echo hi > /tmp/$(whoami)/x",
      "echo hi > $HOME/x",
      "echo hi > ~/x",
      "echo hi > \"$TMPDIR/../../x\"",
      "echo a > /tmp/x && echo b > src/y",
      "echo a > src/y && echo b > /tmp/x",
      "echo a > /tmp/x; rm /tmp/x src/y",
      "rm /tmp/a ./b",
      "touch /tmp/a ./b",
      "cp /tmp/a src/b",
      "mv /tmp/a src/b",
      "mv src/a /tmp/b",
      "kb get x | tee /tmp/x src/y",
      "sed -i 's/a/b/' /tmp/f src/g",
      "sed -i 's/a/b/' src/g",
      "curl -o src/x https://example.com",
      "curl -O https://example.com/a.tgz",
      "wget https://example.com/a.tgz",
      "find . -name '*.orig' -delete",
      "find /tmp/x src -delete",
      "git apply p.diff",
      "git -C server apply p.diff",
      "bash -c 'echo a > /tmp/x; echo b > src/y'",
      "python3 -c \"open('/tmp/x','w').write('1')\"",
      "cat <<EOF > src/brief.md\nx\nEOF",
    ];
    for (const c of bad) expect([c, bashWritesFiles(c)]).toEqual([c, true]);
  });

  test("the session scratchpad from the hook input is an extra allowed root", () => {
    expect(bashWritesFiles("echo hi > /work/scratch/brief.md")).toBe(true);
    expect(bashWritesFiles("echo hi > /work/scratch/brief.md", ["/work/scratch"])).toBe(false);
    expect(bashWritesFiles("echo hi > /work/scratch/../src/x", ["/work/scratch"])).toBe(true);
    expect(isTempTarget("/work/scratch", ["/work/scratch"])).toBe(false);
  });

  test("heredoc briefs for agy-run may contain < and > (known bug of the old guard)", () => {
    const cmd = "cd server && agy-run --worktree docker <<'EOF'\nGOAL: use <button type=button> -> then `a > b` and 2>&1\nCONTEXT: x >> y\nEOF";
    expect(bashWritesFiles(cmd)).toBe(false);
    expect(bashWritesFiles("kb put --type note --title t <<'EOF'\n- a -> b\n- <tag>\nEOF")).toBe(false);
  });

  test("a write after the heredoc is still caught", () => {
    expect(bashWritesFiles("cat <<'EOF'\nhello\nEOF\necho x > out")).toBe(true);
  });

  test("splitHeredocs separates body from command", () => {
    const r = splitHeredocs("cat <<-X\n\tbody\nX\nls");
    expect(r.text).toBe("cat <<-X\nls");
    expect(r.heredocs[0].body).toBe("\tbody");
  });
});

const brief = (size: string, rest = "") => `GOAL: x\n${size}\n${rest}`;
const typistBrief = (size: string) => brief(size, "READ: a.ts\nCHECK: bun test");
const spawn = (subagent_type: string | undefined, prompt: string) => handle(pre("Agent", { description: "job", subagent_type, prompt }), dir);

describe("size limits on a new worker", () => {
  beforeEach(turnOn);

  test("jobs within the limits, and other agents, pass", () => {
    const ok: [string | undefined, string][] = [
      ["coder", brief("SIZE: tests=0 files=2")],
      ["coder", brief("CRITIC: ok. SIZE: tests=14 files=9.")],
      [undefined, brief("SIZE: tests=3 files=1")],
      ["typist", typistBrief("SIZE: tests=12 files=1")],
      ["coder", brief("SIZE: tests=40 files=3", "SPLIT: no, one table of cases")],
      ["general-purpose", brief("SIZE: tests=? files=1 SPLIT: no, research only")],
      ["planner", "no size"],
      ["critic", "no size"],
      ["verifier", "no size"],
    ];
    for (const [type, prompt] of ok) expect([type, prompt, spawn(type, prompt)]).toEqual([type, prompt, null]);
  });

  test("jobs over the limits or without their lines are refused", () => {
    const bad: [string | undefined, string, string][] = [
      ["coder", brief("no size"), "no size line"],
      [undefined, brief("SIZE: tests=N files=M"), "no size line"],
      ["coder", brief("SIZE: tests=15 files=1"), "tests=15"],
      ["coder", brief("SIZE: tests=? files=1"), "tests=?"],
      ["general-purpose", brief("SIZE: tests=30 files=1", "SPLIT: no,"), "tests=30"],
      ["coder", brief("SIZE: tests=30 files=1", "Refused unless it has `SPLIT: no, REASON`."), "tests=30"],
      ["typist", typistBrief("SIZE: tests=13 files=1"), "at most 12"],
      ["typist", typistBrief("SIZE: tests=? files=1"), "at most 12"],
      ["typist", typistBrief("SIZE: tests=20 files=1\nSPLIT: no, small"), "at most 12"],
      ["typist", typistBrief("SIZE: tests=5 files=2"), "files=2"],
      ["typist", brief("SIZE: tests=5 files=1", "CHECK: bun test"), "READ:"],
      ["typist", brief("SIZE: tests=5 files=1", "READ: a.ts"), "CHECK:"],
    ];
    for (const [type, prompt, why] of bad) expect([prompt, spawn(type, prompt)]).toEqual([prompt, expect.stringContaining(why)]);
  });

  test("every accepted SPLIT is logged with time, description and reason", () => {
    spawn("coder", brief("SIZE: tests=2 files=1"));
    spawn("coder", brief("SIZE: tests=20 files=1", "SPLIT: no, one table"));
    spawn("coder", brief("no size", "SPLIT: no, refused anyway"));
    spawn("coder", brief("SIZE: tests=? files=1", "SPLIT: no, unknown yet"));
    const log = readFileSync(join(dir, "split-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(log).toEqual([
      { time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), description: "job", reason: "one table" },
      { time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), description: "job", reason: "unknown yet" },
    ]);
  });
});

/** A session log folder as Claude Code writes it: agent-ID.meta.json and agent-ID.jsonl under <session>/subagents. */
function agentFiles(id: string, agentType: string, firstPrompt = "") {
  const logs = join(dir, "project", S, "subagents");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, `agent-${id}.meta.json`), JSON.stringify({ agentType }));
  const lines = [{ type: "attachment" }, { type: "user", message: { content: firstPrompt } }, { type: "user", isMeta: true, message: { content: "SPLIT: no, not the brief" } }];
  writeFileSync(join(logs, `agent-${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}
const transcript = () => ({ transcript_path: join(dir, "project", `${S}.jsonl`) });

describe("size limits on a follow-up message", () => {
  test("long messages to workers need a size line, and a size line is held to the limits", () => {
    turnOn();
    for (const type of ["coder", "typist", "general-purpose", "planner"]) agentFiles(`a-${type}`, type);
    agentFiles("a-broken", "coder");
    writeFileSync(join(dir, "project", S, "subagents", "agent-a-broken.meta.json"), "not json");
    const send = (to: string, message: string) => {
      try {
        // the hook also gets `content`, a shortened copy of the message
        return handle(pre("SendMessage", { to, summary: "next", message, content: `${message.slice(0, 40)}…` }, transcript()), dir);
      } catch {
        return null; // an error inside the hook allows the call
      }
    };
    const long = "x".repeat(1001);
    const ok: [string, string][] = [
      ["a-coder", "carry on"],
      ["a-coder", "x".repeat(1000)],
      ["a-coder", `${long}\nSIZE: tests=4 files=1`],
      ["a-typist", `${long}\nSIZE: tests=12 files=1\nREAD: a.ts\nCHECK: bun test`],
      ["a-typist", "SIZE: tests=2 files=1"],
      ["a-planner", long],
      ["a-unknown", long],
      ["a-broken", long],
      ["Some Peer [30a1b0]", long],
    ];
    for (const [to, message] of ok) expect([to, send(to, message)]).toEqual([to, null]);
    const bad: [string, string, string][] = [
      ["a-coder", long, "over 1000 characters"],
      ["a-general-purpose", long, "over 1000 characters"],
      ["a-coder", "SIZE: tests=15 files=1", "tests=15"],
      ["a-typist", "SIZE: tests=13 files=1", "at most 12"],
      ["a-typist", `${long}\nSIZE: tests=2 files=1\nCHECK: bun test`, "READ:"],
      ["a-typist", `${long}\nSIZE: tests=2 files=1\nREAD: a.ts`, "CHECK:"],
    ];
    for (const [to, message, why] of bad) expect([to, send(to, message)]).toEqual([to, expect.stringContaining(why)]);
  });
});

describe("new tests written inside a worker", () => {
  beforeEach(turnOn);

  // markers are built here so that this file's own test count stays honest
  const tests = (n: number, mark = "test(") => Array.from({ length: n }, (_, i) => `  ${mark}"case ${i}", f);`).join("\n");
  const inWorker = (agent_type: string, agent_id: string, tool_name: string, tool_input: object) =>
    handle(pre(tool_name, tool_input, { agent_id, agent_type, ...transcript() }), dir);
  const add = (type: string, id: string, n: number, mark?: string) => inWorker(type, id, "Edit", { file_path: "/p/a.test.ts", old_string: "x", new_string: tests(n, mark) });
  const refused = expect.stringContaining("return the rest as a list");

  test("a coder is refused at its 15th new test and a typist at its 13th, added up per agent", () => {
    for (const [id, type] of [["c1", "coder"], ["c2", "coder"], ["t1", "typist"]]) agentFiles(id, type, "SIZE: tests=3 files=1");
    expect(add("coder", "c1", 9)).toBeNull();
    expect(add("coder", "c1", 5, "it(")).toBeNull();
    expect(add("coder", "c1", 1, "#[test]")).toEqual(refused);
    expect(add("coder", "c1", 0)).toBeNull(); // the refused call is not counted and other edits go on
    expect(add("coder", "c2", 14)).toBeNull();
    expect(inWorker("coder", "c2", "Write", { file_path: join(dir, "new.test.ts"), content: tests(1) })).toEqual(refused);
    expect(add("typist", "t1", 12)).toBeNull();
    expect(inWorker("typist", "t1", "MultiEdit", { file_path: "/p/a.test.ts", edits: [{ old_string: "x", new_string: tests(1) }] })).toEqual(refused);
  });

  test("test markers of the other languages are counted, look-alikes are not", () => {
    const marks = ["#[test]", "#[tokio::test]", '#[tokio::test(flavor = "multi_thread")]', "test.each([1])(", "it.each(t)(", "def test_a():", "async def test_a():", "func TestA(t) {", "@Test"];
    const others = ["#[cfg(test)]", "contest(", "submit(", "def testing():", "func testA() {", "@testable import A", "// test("];
    [...marks, ...others].forEach((mark, i) => {
      agentFiles(`m${i}`, "coder", "SIZE: tests=3 files=1");
      const reply = inWorker("coder", `m${i}`, "Edit", { file_path: "/p/a", old_string: "x", new_string: `  ${mark}\n`.repeat(15) });
      expect([mark, reply !== null]).toEqual([mark, marks.includes(mark)]);
    });
  });

  test("an accepted SPLIT in the worker's own brief lifts the limit for a coder only", () => {
    agentFiles("c1", "coder", "SIZE: tests=30 files=1\nSPLIT: no, one table");
    agentFiles("t1", "typist", "SPLIT: no, one table");
    agentFiles("c2", "coder", "a brief that only says `SPLIT: no, REASON`");
    expect(add("coder", "c1", 30)).toBeNull();
    expect(add("typist", "t1", 30)).toEqual(refused);
    expect(add("coder", "c2", 30)).toEqual(refused);

    // an accepted follow-up is a new job: the count starts over and its SPLIT, or lack of one, holds
    const send = (to: string, message: string) => handle(pre("SendMessage", { to, message }, transcript()), dir);
    const jobs: [string, string, number, boolean][] = [
      ["r1", "SIZE: tests=10 files=1", 10, false],
      ["r2", "SIZE: tests=40 files=1\nSPLIT: no, one table", 30, false],
      ["r3", "SIZE: tests=10 files=1", 15, true],
      ["r4", "carry on", 10, true],
      ["r5", "SIZE: tests=40 files=1", 10, true], // refused message: nothing changes
    ];
    for (const [id, message, n, over] of jobs) {
      agentFiles(id, "coder", "SIZE: tests=10 files=1");
      expect(add("coder", id, 10)).toBeNull();
      send(id, message);
      expect([id, add("coder", id, n) !== null]).toEqual([id, over]);
    }
    send("c1", "SIZE: tests=5 files=1");
    expect(add("coder", "c1", 15)).toEqual(refused); // the brief's SPLIT ended with its job
  });

  test("tests written through heredocs count like written files", () => {
    const old = join(dir, "old.test.ts");
    writeFileSync(old, tests(20));
    const heredoc = (head: string, body: string) => `${head}\n${body}\nEOF`;
    const diff = (plus: number, minus: number) => ["@@ -1 +1 @@", ...tests(minus).split("\n").map((l) => `-${l}`), ...tests(plus).split("\n").map((l) => `+${l}`)].join("\n");
    const code20 = Array(20).fill("test(guard): x").join("\n");
    const cases: [string, boolean][] = [
      [heredoc("cat > new.test.ts <<'EOF'", tests(15)), true],
      [heredoc(`cat > ${old} <<EOF`, tests(35)), true],
      [heredoc(`cat >> ${old} <<EOF`, tests(15)), true],
      [heredoc("mkdir -p x && tee -a old.test.ts <<EOF", tests(15)), true],
      [heredoc("python3 - <<'EOF'", tests(15)), true],
      [heredoc("git apply <<'EOF'", diff(15, 0)), true],
      [heredoc(`cat > ${old} <<EOF`, tests(34)), false],
      [heredoc(`cd ${dir} && cat <<'EOF' > old.test.ts`, tests(34)), false],
      [heredoc("tee old.test.ts >/dev/null <<EOF", tests(34)), false],
      [heredoc("cat <<EOF | tee old.test.ts", tests(34)), false],
      [heredoc("git apply <<'EOF'", diff(20, 20)), false],
      [`printf '${"test(\\n".repeat(20)}' > a.test.ts`, false],
      [heredoc("git commit -F - <<'EOF'", code20), false],
      [heredoc("git commit -m \"$(cat <<'EOF'", code20) + "\n)\"", false],
      [heredoc("cat > /tmp/report.txt <<'EOF'", code20), false],
      [heredoc("gh pr comment 1 --body-file - <<'EOF'", code20), false],
      [heredoc("patch -p1 <<'EOF'", diff(15, 0)), true],
      [`${heredoc("cat > new.test.ts <<'EOF'", tests(15))}\n&& git commit -m "$(cat <<'EOF'\nfix\nEOF\n)"`, true],
      [`git commit -m "$(cat <<'EOF'\n${code20}\nEOF\n)" && cat > a.test.ts <<'E2'\n${tests(15)}\nE2`, true],
      [`git commit -m "$(cat <<'EOF'\n${code20}\nEOF\n)" && cat > notes.md <<'E2'\nharmless text\nE2`, false],
      [`gh pr create --body "$(cat <<'EOF'\n${code20}\nEOF\n)"`, false],
    ];
    cases.forEach(([command, over], i) => {
      agentFiles(`b${i}`, "coder", "SIZE: tests=3 files=1");
      const reply = handle(pre("Bash", { command }, { agent_id: `b${i}`, agent_type: "coder", cwd: dir, ...transcript() }), dir);
      expect([command, reply !== null]).toEqual([command, over]);
    });
  });

  test("moved or rewritten tests, other agents and unreadable logs pass", () => {
    const file = join(dir, "old.test.ts");
    writeFileSync(file, tests(20));
    for (const id of ["c1", "c2", "c3", "p1"]) agentFiles(id, "coder", "SIZE: tests=0 files=1");
    const calls: [string, string, string, object][] = [
      ["coder", "c1", "MultiEdit", { file_path: file, edits: [{ old_string: tests(20), new_string: "" }, { old_string: "x", new_string: tests(20) }] }],
      ["coder", "c2", "Write", { file_path: file, content: `// moved\n${tests(20)}` }],
      ["coder", "c3", "Edit", { file_path: file, old_string: tests(20), new_string: tests(34) }],
      ["coder", "c3", "Edit", { file_path: file, old_string: "x", new_string: "const s = 'test(';\n".repeat(20) }],
      ["planner", "p1", "Edit", { file_path: file, old_string: "x", new_string: tests(30) }],
      ["general-purpose", "p1", "Edit", { file_path: file, old_string: "x", new_string: tests(30) }],
      ["coder", "no-log", "Bash", { command: "rm -rf x" }],
    ];
    for (const [type, id, tool, ti] of calls) expect([id, tool, inWorker(type, id, tool, ti)]).toEqual([id, tool, null]);
    // over the limit with a brief that cannot be read: allowed, and written down
    expect(existsSync(join(dir, "guard-log.jsonl"))).toBe(false);
    agentFiles("empty", "coder");
    writeFileSync(join(dir, "project", S, "subagents", "agent-empty.jsonl"), "");
    for (const id of ["no-log", "empty"]) expect(add("coder", id, 20)).toBeNull();
    const log = readFileSync(join(dir, "guard-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(log.map((l) => l.agent_id)).toEqual(["no-log", "empty"]);
  });
});

describe("hook process", () => {
  async function run(input: object) {
    const p = Bun.spawn(["bun", guard], { env: { ...process.env, KB_HOME: dir }, stdin: new Response(JSON.stringify(input)), stdout: "pipe", stderr: "pipe" });
    return { out: (await new Response(p.stdout).text()).trim(), code: await p.exited };
  }

  test("end to end: on, deny in main, allow in subagent, off", async () => {
    expect((await run({ hook_event_name: "PostToolUse", session_id: S, tool_name: "Skill", tool_input: { skill: "orchestrate" } })).out).toBe("");
    const denied = await run({ hook_event_name: "PreToolUse", session_id: S, tool_name: "Write", tool_input: { file_path: "/x" } });
    expect(denied.code).toBe(0);
    expect(JSON.parse(denied.out)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DENY_EDIT },
    });
    expect(denied.out).toBe(denyOutput(DENY_EDIT));
    expect((await run({ hook_event_name: "PreToolUse", session_id: S, agent_id: "a", tool_name: "Write", tool_input: {} })).out).toBe("");
    await run({ hook_event_name: "UserPromptSubmit", session_id: S, prompt: "/orchestrate-off" });
    expect((await run({ hook_event_name: "PreToolUse", session_id: S, tool_name: "Write", tool_input: {} })).out).toBe("");
  });

  test("with the mode off or unusable input, jobs and workers are never refused", async () => {
    const agent = pre("Agent", { subagent_type: "coder", prompt: "no size" });
    const writes = pre("Edit", { old_string: "x", new_string: "test(1)\n".repeat(30) }, { agent_id: "c1", agent_type: "coder" });
    for (const input of [agent, writes]) expect((await run(input)).out).toBe("");
    await run({ hook_event_name: "UserPromptSubmit", session_id: S, prompt: "/orchestrate" });
    const unusable = [writes, pre("Agent", {}), pre("Agent", { subagent_type: "coder", prompt: 7 }), pre("SendMessage", { to: "../x" }), { ...writes, tool_input: { edits: 1 }, tool_name: "MultiEdit" }];
    for (const input of unusable) expect([input, (await run(input)).out]).toEqual([input, ""]);
    expect(JSON.parse((await run(agent)).out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("garbage input never blocks (exit 0, no output)", async () => {
    const p = Bun.spawn(["bun", guard], { env: { ...process.env, KB_HOME: dir }, stdin: new Response("not json"), stdout: "pipe" });
    expect(await p.exited).toBe(0);
    expect((await new Response(p.stdout).text()).trim()).toBe("");
  });
});
