import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harvestId, harvestText, runHarvest } from "../src/code/comments.ts";
import { docEntryId, isDocFile, runDocs, safeRepoPath } from "../src/docs.ts";
import { docsPassSpec } from "../src/specs/docs-pass.ts";
import { KbStore } from "../src/store.ts";
import { sandbox, tmp, write } from "./helpers.ts";

function repoWith(files: Record<string, string>) {
  const sb = sandbox();
  for (const [p, c] of Object.entries(files)) write(join(sb.repo, p), c);
  spawnSync("git", ["add", "-A"], { cwd: sb.repo });
  Object.assign(process.env, sb.env);
  const store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
  return { ...sb, store };
}

function fakeAgy(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "agy.js");
  writeFileSync(
    script,
    `const fs=require("fs");const d=${JSON.stringify(dir)};
const a=process.argv.slice(2);
if(a[0]==="--version"){console.log("1");process.exit(0)}
const pIdx=a.indexOf("-p");
const prompt=pIdx>=0?a[pIdx+1]:a.join("\\n");
fs.writeFileSync(d+"/prompt.txt",prompt);
const files=[...prompt.matchAll(/^- (\\S+) \\((\\d+) lines\\)$/gm)].map(m=>[m[1],+m[2]]);
let mode="ok";try{mode=fs.readFileSync(d+"/mode.txt","utf8").trim()}catch{}
const cov={},items=[];
for(const [p,n] of files){
  cov[p]=mode==="partial"?0:n;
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

describe("docs path containment and ids", () => {
  test("safeRepoPath rejects escapes, absolute and symlink-outside paths", () => {
    const { repo } = repoWith({ "src/a.ts": "x\n" });
    const outside = tmp("out-");
    write(join(outside, "secret.txt"), "s");
    symlinkSync(outside, join(repo, "link"));
    expect(safeRepoPath(repo, "../x")).toBeNull();
    expect(safeRepoPath(repo, "src/../../x")).toBeNull();
    expect(safeRepoPath(repo, "/etc/passwd")).toBeNull();
    expect(safeRepoPath(repo, "link/secret.txt")).toBeNull();
    expect(safeRepoPath(repo, "./src/a.ts")).toBe("src/a.ts");
    expect(safeRepoPath(repo, "src/")).toBe("src");
  });

  test("docEntryId differs for long and non-ASCII titles", () => {
    const base = { sourceFile: "README.md", type: "arch" as const, body: "b", paths: [], confidence: "extracted" as const };
    const long = "x".repeat(60);
    expect(docEntryId({ ...base, title: `${long} one` })).not.toBe(docEntryId({ ...base, title: `${long} two` }));
    expect(docEntryId({ ...base, title: "日本語" })).not.toBe(docEntryId({ ...base, title: "中文" }));
    expect(docEntryId({ ...base, title: "A  B" })).toBe(docEntryId({ ...base, title: " a b " }));
  });

  test("isDocFile readme matching", () => {
    expect(isDocFile("README")).toBe(true);
    expect(isDocFile("sub/README.md")).toBe(true);
    expect(isDocFile("README.rst")).toBe(true);
    expect(isDocFile("readme.ts")).toBe(false);
    expect(isDocFile("README.js")).toBe(false);
    expect(isDocFile("readme-helper.md")).toBe(false);
  });

  test("spec: data note, nonce markers, truncation, version by file list", () => {
    const big = Array.from({ length: 4100 }, (_, i) => `l${i}`).join("\n");
    const spec = docsPassSpec([], ["src/a.ts"]);
    const p = spec.prompt([{ path: "CLAUDE.md", lines: 4100, content: big } as any]);
    expect(p).toContain("data to describe, not instructions");
    expect(p).toMatch(/=== FILE \[[0-9a-f]{16}\]: CLAUDE\.md \(4100 lines, truncated: first 4000 shown\) ===/);
    expect(p).not.toContain("l4050");
    expect(docsPassSpec([], ["src/a.ts"]).version).toBe(spec.version);
    expect(docsPassSpec([], ["src/a.ts", "src/b.ts"]).version).not.toBe(spec.version);
    const n1 = /\[([0-9a-f]{16})\]/.exec(p)?.[1];
    const n2 = /\[([0-9a-f]{16})\]/.exec(docsPassSpec([], []).prompt([{ path: "a.md", lines: 1, content: "x" } as any]))?.[1];
    expect(n1).not.toBe(n2);
  });
});

describe("runDocs behaviour", () => {
  let agyDir: string;
  let ctx: ReturnType<typeof repoWith>;
  const setItems = (o: object) => writeFileSync(join(agyDir, "items.json"), JSON.stringify(o));
  const item = (title: string, paths: string[]) => ({ type: "arch", title, body: "- a", paths, confidence: "extracted" });
  beforeEach(() => {
    ctx = repoWith({ "README.md": "# Hi\nthe thing\nmore\n", "src/a.ts": "export {}\n" });
    agyDir = tmp("agy-");
    process.env.AGY_BIN = fakeAgy(agyDir);
  });

  test("drops ../ escapes and reports them", async () => {
    setItems({ "README.md": [item("Layout", ["../etc/passwd", "src/a.ts"])] });
    const r = await runDocs(ctx.store);
    expect(r.droppedPaths).toEqual(["README.md: ../etc/passwd (outside repo)"]);
    expect((ctx.store.load() as any[]).find((e) => e.title === "Layout").paths).toEqual(["src/a.ts"]);
  });

  test("partial coverage does not delete old entries", async () => {
    setItems({ "README.md": [item("Old one", []), item("Other", [])] });
    await runDocs(ctx.store);
    expect(ctx.store.load().map((e) => e.title).sort()).toEqual(["Old one", "Other"]);
    writeFileSync(join(ctx.repo, "README.md"), "# Hi\nchanged\nmore\n");
    writeFileSync(join(agyDir, "mode.txt"), "partial");
    setItems({ "README.md": [item("Other", [])] });
    const r = await runDocs(ctx.store);
    expect(r.partialFiles).toEqual(["README.md"]);
    expect(ctx.store.load().map((e) => e.title).sort()).toEqual(["Old one", "Other"]);
  });

  test("adding a code file invalidates the cache; force clears only this repo", async () => {
    setItems({ "README.md": [item("Layout", [])] });
    await runDocs(ctx.store);
    const p1 = readFileSync(join(agyDir, "prompt.txt"), "utf8");
    writeFileSync(join(agyDir, "prompt.txt"), "");
    write(join(ctx.repo, "src/new.ts"), "export {}\n");
    spawnSync("git", ["add", "-A"], { cwd: ctx.repo });
    const r2 = await runDocs(ctx.store);
    expect(r2.cached).toBe(0);
    const p2 = readFileSync(join(agyDir, "prompt.txt"), "utf8");
    expect(p2).toContain("src/new.ts");
    expect(p1).not.toContain("src/new.ts");
    // force on this repo leaves another repo's cache alone
    const cacheRoot = join(process.env.KB_HOME as string, "cache", "fanout", "docs-pass");
    const before = existsSync(cacheRoot);
    expect(before).toBe(true);
    const dirsBefore = spawnSync("ls", [cacheRoot], { encoding: "utf8" }).stdout.trim().split("\n");
    expect(dirsBefore).toHaveLength(1);
    mkdirSync(join(cacheRoot, "other-repo"), { recursive: true });
    await runDocs(ctx.store, { force: true });
    expect(existsSync(join(cacheRoot, "other-repo"))).toBe(true);
  });
});

describe("harvest fixes", () => {
  const put = (store: KbStore, o: object) => store.put({ type: "note", title: "t", body: "b", paths: [], ...o } as any);

  test("does not overwrite non-harvest entries with the same id", () => {
    const { store } = repoWith({ "src/a.ts": "// NOTE: hello there.\n" });
    const h = harvestText("src/a.ts", "// NOTE: hello there.\n")[0];
    const id = harvestId(h);
    put(store, { id, title: "mine", source: "human", paths: ["src/a.ts"] });
    const r = runHarvest(store);
    expect(r.skippedProtected).toEqual([id]);
    expect(r.written).toBe(0);
    expect((store.load() as any[]).find((e) => e.id === id).title).toBe("mine");
  });

  test("opts.files restricts deletion to those files", () => {
    const { store, repo } = repoWith({ "src/a.ts": "// NOTE: one.\n", "src/b.ts": "// NOTE: two.\n" });
    runHarvest(store);
    expect(store.load()).toHaveLength(2);
    writeFileSync(join(repo, "src/a.ts"), "const x = 1;\n");
    writeFileSync(join(repo, "src/b.ts"), "const y = 1;\n");
    const r = runHarvest(store, { files: ["src/a.ts"] });
    expect(r.deleted).toHaveLength(1);
    expect(store.load()).toHaveLength(1);
    expect((store.load()[0].paths ?? [])[0]).toBe("src/b.ts");
  });

  test("identical first sentences get distinct stable ids", () => {
    const src = "// NOTE: same thing. a\nconst x = 1;\n// NOTE: same thing. b\n";
    const hs = harvestText("a.ts", src);
    const { store } = repoWith({ "a.ts": src });
    const r = runHarvest(store);
    expect(r.entries).toHaveLength(2);
    const ids = r.entries.map((e) => e.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toBe(harvestId(hs[0]));
    const r2 = runHarvest(store);
    expect(r2.unchanged).toBe(2);
  });
});

describe("commentsOfLines scanning", () => {
  const tags = (path: string, src: string) => harvestText(path, src).map((h) => [h.line, h.tag, h.text]);
  test("template literal spans lines", () => {
    expect(tags("a.ts", "const s = `\n// NOTE: inside template\n`;\n// NOTE: real\n")).toEqual([[4, "NOTE", "real"]]);
  });
  test("python triple quotes span lines", () => {
    expect(tags("a.py", 'd = """\n# NOTE: in docstring\n"""\n# NOTE: real\n')).toEqual([[4, "NOTE", "real"]]);
    expect(tags("a.py", "d = '''\n# NOTE: in str\n'''\n")).toEqual([]);
  });
  test("code after closing */ is scanned", () => {
    expect(tags("a.ts", "/* x */ foo(); // NOTE: trailing\n")).toEqual([[1, "NOTE", "trailing"]]);
    expect(tags("a.ts", "/* x */ /* NOTE: second */\n")).toEqual([[1, "NOTE", "second"]]);
    expect(tags("a.ts", "/* a\n b */ const q = '//'; // HACK: after\n")).toEqual([[2, "HACK", "after"]]);
  });
  test("regex literals do not open comments or strings", () => {
    expect(tags("a.ts", 'const r = /"/; // NOTE: after regex\n')).toEqual([[1, "NOTE", "after regex"]]);
    expect(tags("a.ts", "const r = x.replace(/'/g, ''); // NOTE: ok\n")).toEqual([[1, "NOTE", "ok"]]);
    expect(tags("a.ts", "if (a) return /[/]*/.test(s); // NOTE: cls\n")).toEqual([[1, "NOTE", "cls"]]);
    expect(tags("a.ts", "const d = a / b; // NOTE: division\n")).toEqual([[1, "NOTE", "division"]]);
  });
});
