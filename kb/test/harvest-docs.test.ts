import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harvestComments, harvestText } from "../src/code/comments.ts";
import { findDocFiles, runDocs } from "../src/docs.ts";
import { KbStore } from "../src/store.ts";
import { sandbox, tmp, write } from "./helpers.ts";

describe("harvestText", () => {
  test("TS line, block and continuation comments", () => {
    const src = [
      "const a = 1; // NOTE: trailing one",
      "// WHY: first sentence. second",
      "// continues here",
      "",
      "/* HACK: block form",
      " * more block text */",
      "const s = 'NOTE: not a comment';",
      'const u = "http://x"; // FIXME: after string',
      "/**",
      " * SAFETY: doc comment",
      " */",
    ].join("\n");
    const h = harvestText("a.ts", src);
    expect(h.map((x) => [x.line, x.tag, x.text])).toEqual([
      [1, "NOTE", "trailing one"],
      [2, "WHY", "first sentence. second continues here"],
      [5, "HACK", "block form more block text"],
      [8, "FIXME", "after string"],
      [10, "SAFETY", "doc comment"],
    ]);
  });
  test("Go, Rust, Svelte", () => {
    expect(harvestText("a.go", "x := 1 // INVARIANT: sorted\n").map((x) => x.tag)).toEqual(["INVARIANT"]);
    expect(harvestText("a.rs", "/// SAFETY: ptr valid\n//! NOTE(me): crate doc\nlet x: &'a str = y; // WHY: lifetime\n").map((x) => x.text)).toEqual([
      "ptr valid",
      "crate doc",
      "lifetime",
    ]);
    expect(harvestText("a.svelte", "<script>\n  // HACK: workaround\n  let a = 1;\n</script>\n<p>NOTE: html text</p>\n")).toHaveLength(1);
  });
  test("hash comments in shell and python", () => {
    expect(harvestText("a.sh", "#!/bin/sh\necho ${#x} # NOTE: len\n# FIXME: later\n# more\n").map((x) => [x.tag, x.text])).toEqual([
      ["NOTE", "len"],
      ["FIXME", "later more"],
    ]);
    expect(harvestText("a.py", 'x = "# NOTE: str"\n# HACK: py\n')).toHaveLength(1);
    expect(harvestText("a.txt", "// NOTE: x")).toEqual([]);
  });
});

function repoWith(files: Record<string, string>) {
  const sb = sandbox();
  for (const [p, c] of Object.entries(files)) write(join(sb.repo, p), c);
  spawnSync("git", ["add", "-A"], { cwd: sb.repo });
  Object.assign(process.env, sb.env);
  const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
  return { ...sb, store };
}

describe("kb harvest", () => {
  test("harvestComments uses the file list, skips generated dirs", () => {
    const { repo } = repoWith({ "src/a.ts": "// NOTE: x\n", "node_modules/p/i.ts": "// NOTE: y\n", "README.md": "NOTE: z\n" });
    expect(harvestComments(repo).map((h) => h.path)).toEqual(["src/a.ts"]);
  });

  test("idempotent, updates in place, deletes vanished comments", async () => {
    const { repo, store } = repoWith({ "src/a.ts": "// WHY: because. more\n// HACK: temp\nconst x = 1;\n" });
    const { runHarvest } = await import("../src/code/comments.ts");
    const r1 = runHarvest(store);
    expect(r1.written).toBe(2);
    const e1 = store.load();
    expect(e1.map((e) => e.type).sort()).toEqual(["decision", "gotcha"]);
    const d = e1.find((e) => e.type === "decision") as any;
    expect(d.source).toBe("comment");
    expect(d.confidence).toBe("extracted");
    expect(d.tags).toEqual(["harvested", "why"]);
    expect(d.paths).toEqual(["src/a.ts"]);
    expect(d.title).toBe("because.");
    expect(d.body).toContain("src/a.ts:1");
    const text1 = readFileSync(store.file, "utf8");
    const r2 = runHarvest(store);
    expect(r2.written).toBe(0);
    expect(readFileSync(store.file, "utf8")).toBe(text1);
    // a human entry is never touched
    store.put({ type: "note", title: "mine", body: "x", id: "note-mine" });
    writeFileSync(join(repo, "src/a.ts"), "// WHY: because. changed\nconst x = 1;\n");
    const r3 = runHarvest(store);
    expect(r3.deleted).toHaveLength(1);
    expect(store.load().map((e) => e.id).sort().includes("note-mine")).toBe(true);
    expect(store.load()).toHaveLength(2);
    const dry = runHarvest(store, { dryRun: true });
    expect(dry.written).toBe(0);
  });
});

// ---- docs pass ----------------------------------------------------------------------------

function fakeAgy(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "agy.js");
  writeFileSync(
    script,
    `const fs=require("fs");const d=${JSON.stringify(dir)};
const a=process.argv.slice(2);
if(a[0]==="--version"){console.log("1");process.exit(0)}
fs.appendFileSync(d+"/calls.log","call\\n");
const pIdx=a.indexOf("-p");
const prompt=pIdx>=0?a[pIdx+1]:a.join("\\n");
fs.writeFileSync(d+"/prompt.txt",prompt);
const files=[...prompt.matchAll(/^- (\\S+) \\((\\d+) lines\\)$/gm)].map(m=>[m[1],+m[2]]);
let mode="ok";try{mode=fs.readFileSync(d+"/mode.txt","utf8").trim()}catch{}
if(mode==="fail"){process.stdout.write("boom");process.exit(1)}
const cov={},items=[];
for(const [p,n] of files){
  cov[p]=n;
  const cfg=JSON.parse(fs.readFileSync(d+"/items.json","utf8"));
  for(const it of (cfg[p]||[]))items.push({sourceFile:p,...it});
}
console.log(JSON.stringify({conversation_id:"c",status:"SUCCESS",response:JSON.stringify({coverage:cov,items}),usage:{input_tokens:1,output_tokens:1}}));
`,
  );
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec bun "${script}" "$@"\n`, { mode: 0o755 });
  return bin;
}

describe("kb docs", () => {
  let agyDir: string;
  let ctx: ReturnType<typeof repoWith>;
  const setItems = (o: object) => writeFileSync(join(agyDir, "items.json"), JSON.stringify(o));
  const calls = () => (existsSync(join(agyDir, "calls.log")) ? readFileSync(join(agyDir, "calls.log"), "utf8").split("\n").filter(Boolean).length : 0);
  const item = (title: string, paths: string[], extra: object = {}) => ({
    type: "arch",
    title,
    body: "- a\n- b",
    paths,
    confidence: "extracted",
    ...extra,
  });

  beforeEach(() => {
    ctx = repoWith({
      "README.md": "# Hi\nthe thing\n",
      "docs/design.md": "# Design\ntext\n",
      "docs/notes.txt": "not md\n",
      "src/a.ts": "export {}\n",
      "node_modules/x/README.md": "skip\n",
      "plans/p.md": "plan\n",
      "pkg/SKILL.md": "skill\n",
      ".worktrees/w/README.md": "skip\n",
    });
    agyDir = tmp("agy-");
    process.env.AGY_BIN = fakeAgy(agyDir);
  });

  test("findDocFiles", () => {
    expect(findDocFiles(ctx.repo)).toEqual(["README.md", "docs/design.md", "pkg/SKILL.md", "plans/p.md"]);
  });

  test("writes entries with provenance, drops bad paths, caches, replaces, protects human entries", async () => {
    setItems({
      "README.md": [item("Layout", ["src/a.ts", "src/nope.ts"]), item("Rule", ["src"], { type: "convention", confidence: "inferred" })],
      "docs/design.md": [item("Why bun", [], { type: "decision" })],
    });
    const r1 = await runDocs(ctx.store);
    expect(r1.written).toHaveLength(3);
    expect(r1.droppedPaths).toEqual(["README.md: src/nope.ts"]);
    const es = ctx.store.load() as any[];
    const layout = es.find((e) => e.title === "Layout");
    expect(layout.source).toBe("docs-pass");
    expect(layout.confidence).toBe("extracted");
    expect(layout.paths).toEqual(["src/a.ts"]);
    expect(layout.tags).toEqual(["docs-pass", "doc:README.md"]);
    expect(es.find((e) => e.title === "Rule").confidence).toBe("inferred");
    const prompt = readFileSync(join(agyDir, "prompt.txt"), "utf8");
    expect(prompt).toContain("- src/");

    const n = calls();
    const r2 = await runDocs(ctx.store);
    expect(calls()).toBe(n);
    expect(r2.cached).toBe(4);
    expect(ctx.store.load()).toHaveLength(3);

    // doc changes: "Rule" disappears, human entry with colliding id is protected
    ctx.store.put({ type: "arch", title: "Layout", body: "human", id: layout.id, author: "me", source: "human" } as never);
    writeFileSync(join(ctx.repo, "README.md"), "# Hi\nchanged\n");
    setItems({ "README.md": [item("Layout", ["src/a.ts"])], "docs/design.md": [item("Why bun", [], { type: "decision" })] });
    const r3 = await runDocs(ctx.store);
    expect(r3.skippedProtected).toEqual([layout.id]);
    expect(r3.deleted).toHaveLength(1);
    const after = ctx.store.load() as any[];
    expect(after.find((e) => e.id === layout.id).body).toBe("human");
    expect(after.some((e) => e.title === "Rule")).toBe(false);
    expect(after).toHaveLength(2);
  });

  test("planned items are tagged and prefixed, and the prompt lists repo files", async () => {
    setItems({
      "README.md": [item("Future cache", ["src/a.ts"], { status: "planned" }), item("Now", ["src/a.ts"], { status: "current" })],
    });
    await runDocs(ctx.store);
    const es = ctx.store.load() as any[];
    const pl = es.find((e) => e.title === "Planned: Future cache");
    expect(pl.tags).toEqual(["docs-pass", "doc:README.md", "planned"]);
    expect(pl.confidence).toBe("inferred");
    const now = es.find((e) => e.title === "Now");
    expect(now.tags).toEqual(["docs-pass", "doc:README.md"]);
    const prompt = readFileSync(join(agyDir, "prompt.txt"), "utf8");
    expect(prompt).toContain("Repo files:");
    expect(prompt).toContain("- src/a.ts");
    expect(prompt).not.toContain("- node_modules/");
  });

  test("abort writes nothing and reports the run dir", async () => {
    setItems({});
    writeFileSync(join(agyDir, "mode.txt"), "fail");
    const r = await runDocs(ctx.store);
    expect(r.aborted).toBeTruthy();
    expect(r.runDir).toBeTruthy();
    expect(existsSync(ctx.store.file)).toBe(false);
  });
});
