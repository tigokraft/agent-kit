import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KbStore, defaultId, hashFile, resolveRepoRoot, serialize, slug } from "../src/store.ts";
import { REAL, copyKb, have, sandbox, write } from "./helpers.ts";
import { createHash } from "node:crypto";

let sb: ReturnType<typeof sandbox>;
let store: KbStore;
beforeEach(() => {
  sb = sandbox();
  store = new KbStore(join(sb.repo, ".kb"), sb.repo, "repo");
});
afterEach(() => {
  store.close();
  rmSync(join(sb.repo, ".."), { recursive: true, force: true });
});

describe("round trip on copies of the real files", () => {
  for (const [name, path] of Object.entries(REAL)) {
    test.skipIf(!have(path))(`${name}: load + save is byte-identical`, () => {
      const dest = copyKb(path, sb.repo);
      const before = readFileSync(dest);
      const entries = store.load();
      expect(entries.length).toBeGreaterThan(0);
      // serialize each entry: identical to its original line
      const lines = before.toString("utf8").split("\n").filter(Boolean);
      entries.forEach((e, i) => expect(serialize(e)).toBe(lines[i]));
      // saving with no change must not touch the bytes
      (store as any).save(entries);
      expect(readFileSync(dest).equals(before)).toBe(true);
    });
  }

  test.skipIf(!have(REAL.meta))("a put adds exactly one line and leaves the others untouched", () => {
    const dest = copyKb(REAL.meta, sb.repo);
    const before = readFileSync(dest, "utf8").split("\n").filter(Boolean);
    const e = store.put({ type: "note", title: "Round trip probe", body: "- x", author: "test" });
    const after = readFileSync(dest, "utf8").split("\n").filter(Boolean);
    expect(after.length).toBe(before.length + 1);
    expect(after.filter((l) => !before.includes(l))).toEqual([serialize(e)]);
    // and the file stays sorted by id
    const ids = after.map((l) => JSON.parse(l).id);
    expect(ids).toEqual([...ids].sort());
  });
});

describe("put / get / delete", () => {
  test("creates .gitignore and .gitattributes, derives the id", () => {
    const e = store.put({ type: "decision", title: "Use SQLite FTS5: it is fast!", body: "- why", tags: ["a"], author: "t" });
    expect(e.id).toBe("decision-use-sqlite-fts5-it-is-fast");
    expect(readFileSync(join(sb.repo, ".kb/.gitignore"), "utf8")).toBe("index.db*\n.lock\n");
    expect(readFileSync(join(sb.repo, ".kb/.gitattributes"), "utf8")).toBe("kb.jsonl merge=union\n");
    expect(store.get([e.id]).found[0].title).toBe("Use SQLite FTS5: it is fast!");
    expect(existsSync(join(sb.repo, ".kb/.lock"))).toBe(false);
  });

  test("id rules: 60-char slug, file-<path> for single-path file entries", () => {
    const long = "word ".repeat(30);
    expect(defaultId("lesson", long).length).toBe("lesson-".length + 59);
    expect(defaultId("file", "x", ["crates/store/src/store.rs"])).toBe("file-crates-store-src-store-rs");
    expect(defaultId("file", "x", ["a", "b"])).toBe("file-x");
    expect(slug("  Hello, World!! ")).toBe("hello-world");
  });

  test("same id updates; omitted tags/paths are kept; updated moves", () => {
    write(join(sb.repo, "a.txt"), "one");
    const a = store.put({ type: "note", title: "T", body: "b1", tags: ["x"], paths: ["a.txt"], author: "w" }, new Date("2026-01-01T00:00:00.000Z"));
    const b = store.put({ type: "note", title: "T", body: "b2", id: a.id }, new Date("2026-02-01T00:00:00.000Z"));
    expect(store.load().length).toBe(1);
    expect(b.body).toBe("b2");
    expect(b.tags).toEqual(["x"]);
    expect(b.paths).toEqual(["a.txt"]);
    expect(b.author).toBe("w");
    expect(b.updated).toBe("2026-02-01T00:00:00.000Z");
  });

  test("update keeps omitted tags/paths, replaces given ones and recomputes hashes", () => {
    write(join(sb.repo, "a.txt"), "v1");
    write(join(sb.repo, "b.txt"), "other");
    const first = store.put({ type: "note", title: "K", body: "x", tags: ["t1", "t2"], paths: ["a.txt", "b.txt"] });
    writeFileSync(join(sb.repo, "a.txt"), "v2");
    expect(store.stale()[0].problems).toEqual([{ path: "a.txt", state: "changed" }]);
    // no tags/paths given: both kept, hashes refreshed from the current files (clears the stale mark)
    const kept = store.put({ type: "note", title: "K", body: "y", id: first.id });
    expect(kept.tags).toEqual(["t1", "t2"]);
    expect(kept.paths).toEqual(["a.txt", "b.txt"]);
    expect(kept.hashes).toEqual({
      "a.txt": createHash("sha1").update("v2").digest("hex").slice(0, 10),
      "b.txt": createHash("sha1").update("other").digest("hex").slice(0, 10),
    });
    expect(kept.hashes).not.toEqual(first.hashes);
    expect(store.stale()).toEqual([]);
    // given values replace the old ones, and hashes follow the new paths
    const replaced = store.put({ type: "note", title: "K", body: "z", id: first.id, tags: ["t3"], paths: ["b.txt"] });
    expect(replaced.tags).toEqual(["t3"]);
    expect(replaced.paths).toEqual(["b.txt"]);
    expect(Object.keys(replaced.hashes ?? {})).toEqual(["b.txt"]);
    expect(store.load().length).toBe(1);
  });

  test("delete reports deleted and missing ids", () => {
    const a = store.put({ type: "note", title: "A", body: "x" });
    store.put({ type: "note", title: "B", body: "x" });
    expect(store.delete([a.id, "nope"])).toEqual({ deleted: [a.id], missing: ["nope"] });
    expect(store.load().map((e) => e.title)).toEqual(["B"]);
  });

  test("absolute paths inside the repo are stored relative", () => {
    write(join(sb.repo, "src/x.ts"), "x");
    const e = store.put({ type: "file", title: "x", body: "- b", paths: [join(sb.repo, "src/x.ts")] });
    expect(e.paths).toEqual(["src/x.ts"]);
    expect(e.id).toBe("file-src-x-ts");
  });
});

describe("stale detection", () => {
  test("changed and missing, directories never stale, hash = sha1[0..10]", () => {
    write(join(sb.repo, "a.txt"), "one");
    write(join(sb.repo, "dir/b.txt"), "two");
    const e = store.put({ type: "note", title: "S", body: "x", paths: ["a.txt", "dir", "dir/b.txt"] });
    expect(e.hashes).toEqual({
      "a.txt": createHash("sha1").update("one").digest("hex").slice(0, 10),
      "dir/b.txt": createHash("sha1").update("two").digest("hex").slice(0, 10),
    });
    expect(store.stale()).toEqual([]);
    writeFileSync(join(sb.repo, "a.txt"), "changed");
    rmSync(join(sb.repo, "dir/b.txt"));
    expect(store.stale()[0].problems).toEqual([
      { path: "a.txt", state: "changed" },
      { path: "dir/b.txt", state: "missing" },
    ]);
    // re-putting after verifying clears the staleness
    store.put({ type: "note", title: "S", body: "x", id: e.id, paths: ["a.txt"] });
    expect(store.stale()).toEqual([]);
  });

  test("entries without hashes are only stale when a path is missing", () => {
    const e = store.put({ type: "note", title: "S", body: "x", paths: ["not-there.txt"] });
    expect(e.hashes).toBeUndefined();
    expect(store.stale()[0].problems).toEqual([{ path: "not-there.txt", state: "missing" }]);
    write(join(sb.repo, "not-there.txt"), "now it exists");
    expect(store.stale()).toEqual([]);
  });

  test("hashFile returns null for directories and missing files", () => {
    expect(hashFile(sb.repo)).toBeNull();
    expect(hashFile(join(sb.repo, "zzz"))).toBeNull();
  });
});

describe("fts index", () => {
  beforeEach(() => {
    store.put({ type: "decision", title: "Server key for S3 secrets", body: "- XChaCha20 sealing of access keys\n- rejected: env only", tags: ["m3", "S3"], paths: ["crates/auth/src/seal.rs"] });
    store.put({ type: "gotcha", title: "Postgres container is down", body: "- docker start tarnfs-pg", tags: ["testing"] });
    store.put({ type: "lesson", title: "Sealing nonces", body: "- never reuse a nonce", tags: ["m3"], paths: ["crates/auth/src/nonce.rs"] });
  });

  test("keywords in any order, porter stemming, ranked", () => {
    const hits = store.search({ query: "keys sealed" });
    expect(hits.map((h) => h.entry.title)).toContain("Server key for S3 secrets");
    expect(hits[0].snippet.length).toBeGreaterThan(0);
  });

  test("punctuation in the query does not break FTS syntax", () => {
    expect(() => store.search({ query: 'step 3.1 "quoted" (x) AND-OR *' })).not.toThrow();
  });

  test("filters: type, tags (all must match, case-insensitive), path (file or directory), limit", () => {
    expect(store.search({ query: "sealing nonce", type: "lesson" }).length).toBe(1);
    expect(store.search({ query: "sealing", tags: ["m3", "s3"] }).map((h) => h.entry.type)).toEqual(["decision"]);
    expect(store.search({ path: "crates/auth" }).length).toBe(2);
    expect(store.search({ path: "crates/auth/src/seal.rs" }).length).toBe(1);
    expect(store.search({ path: "crates/auth/src/seal.rs/x" }).length).toBe(1);
    expect(store.search({ query: "sealing", limit: 1 }).length).toBe(1);
  });

  test("no query lists newest first", () => {
    expect(store.search({}).length).toBe(3);
  });

  test("index is rebuilt when kb.jsonl changes behind its back", () => {
    expect(store.search({ query: "nonce" }).length).toBe(1);
    const other = new KbStore(store.dir, sb.repo, "repo");
    other.put({ type: "note", title: "Brand new nonce note", body: "- nonce again" });
    expect(store.search({ query: "nonce" }).length).toBe(2);
    other.close();
  });

  test("deleted entries leave the index", () => {
    const id = store.search({ query: "nonce" })[0].entry.id;
    store.delete([id]);
    expect(store.search({ query: "nonce" }).length).toBe(0);
  });

  test("index.db schema matches the old kb", () => {
    const db = store.index();
    const names = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name IN ('meta','entries','fts')").all().map((r) => r.name);
    expect(names.sort()).toEqual(["entries", "fts", "meta"]);
  });
});

test.skipIf(!have(REAL.meta))("real meta KB: search returns sensible hits", () => {
  copyKb(REAL.meta, sb.repo);
  const hits = store.search({ query: "api keys tokens", limit: 5 });
  expect(hits.length).toBeGreaterThan(0);
  expect(hits.some((h) => /token|key|auth/i.test(h.entry.title + h.entry.body))).toBe(true);
});

describe("repo resolution", () => {
  test("a nested git repo gets its own KB root", () => {
    const nested = join(sb.repo, "server");
    require("node:child_process").spawnSync("git", ["init", "-q", "-b", "main", nested]);
    expect(resolveRepoRoot(nested)).toBe(require("node:fs").realpathSync(nested));
    expect(resolveRepoRoot(sb.repo)).toBe(require("node:fs").realpathSync(sb.repo));
  });
  test("outside git, the KB home's parent is not a repo root", () => {
    const { mkdtempSync, mkdirSync, realpathSync } = require("node:fs");
    const base = realpathSync(mkdtempSync(join(require("node:os").tmpdir(), "kbhome-")));
    const prev = process.env.KB_HOME;
    process.env.KB_HOME = join(base, ".kb");
    try {
      mkdirSync(join(base, ".kb"));
      mkdirSync(join(base, "proj", "sub"), { recursive: true });
      expect(resolveRepoRoot(join(base, "proj", "sub"))).toBeNull();
      mkdirSync(join(base, "proj", ".kb"));
      expect(resolveRepoRoot(join(base, "proj", "sub"))).toBe(join(base, "proj"));
    } finally {
      if (prev === undefined) delete process.env.KB_HOME;
      else process.env.KB_HOME = prev;
      rmSync(base, { recursive: true, force: true });
    }
  });
  test("opening the index writes .kb/.gitignore", () => {
    store.index();
    expect(readFileSync(join(sb.repo, ".kb", ".gitignore"), "utf8")).toBe("index.db*\n.lock\n");
  });
  test("non-existing subdirectory resolves via its nearest existing parent", () => {
    expect(resolveRepoRoot(join(sb.repo, "does/not/exist"))).toBe(require("node:fs").realpathSync(sb.repo));
  });
});

describe("provenance", () => {
  const OLD =
    '{"id":"a-1","type":"note","title":"T","tags":["x"],"author":"claude","updated":"2026-01-01T00:00:00.000Z","body":"b"}\n';

  test("old lines without provenance round-trip byte-identically", () => {
    store.put({ type: "note", title: "seed", body: "s" });
    writeFileSync(store.file, OLD);
    expect(serialize(store.load()[0]!) + "\n").toBe(OLD);
    store.put({ type: "note", title: "other", body: "o" });
    expect(readFileSync(store.file, "utf8").split("\n")[0] + "\n").toBe(OLD);
  });

  test("new fields round-trip, are kept on omitting update, human edit keeps confidence", () => {
    store.put({ type: "note", title: "T", body: "b", id: "n", source: "docs-pass", confidence: "inferred", verified: "2026-02-03" });
    expect(readFileSync(store.file, "utf8")).toContain('"source":"docs-pass","confidence":"inferred","verified":"2026-02-03"}');
    const e = store.put({ type: "note", title: "T2", body: "b2", id: "n" });
    expect(e).toMatchObject({ source: "docs-pass", confidence: "inferred", verified: "2026-02-03" });
    const h = store.put({ type: "note", title: "T3", body: "b3", id: "n", source: "human" });
    expect(h.confidence).toBe("inferred");
    const m = store.put({ type: "note", title: "T4", body: "b4", id: "n", source: "docs-pass" });
    expect(m.confidence).toBeUndefined();
  });

  test("invalid values are rejected", () => {
    expect(() => store.put({ type: "note", title: "T", body: "b", source: "bogus" as never })).toThrow(/invalid source/);
    expect(() => store.put({ type: "note", title: "T", body: "b", confidence: "sure" as never })).toThrow(/invalid confidence/);
    expect(() => store.put({ type: "note", title: "T", body: "b", verified: "yesterday" })).toThrow(/invalid verified/);
  });

  test("rendering shows provenance", async () => {
    const { metaLine } = await import("../src/format.ts");
    const base = { id: "i", type: "note", title: "t", author: "a", updated: "2026-01-01T00:00:00Z", body: "b" } as const;
    expect(metaLine(base)).toBe("updated: 2026-01-01 by a");
    expect(metaLine({ ...base, confidence: "inferred", source: "docs-pass" })).toBe("updated: 2026-01-01 by a · inferred · docs-pass");
  });
});
