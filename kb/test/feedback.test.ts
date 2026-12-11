import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addFeedback, deadEnds, feedbackFile, loadFeedback, needsCheck, queryKey, recordFeedback, renderDeadEnds } from "../src/feedback.ts";
import { renderMap, renderStale, headline } from "../src/format.ts";
import { openKb } from "../src/store.ts";
import { sandbox } from "./helpers.ts";

let sb: ReturnType<typeof sandbox>;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  sb = sandbox();
  for (const k of ["KB_HOME", "KB_GLOBAL_DIR"]) saved[k] = process.env[k];
  Object.assign(process.env, sb.env);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

const T = (m: number) => new Date(Date.UTC(2026, 11, 11, 10, m));

describe("feedback", () => {
  test("wrong flags the entry until it is updated; useful clears it", () => {
    const kb = openKb(sb.repo);
    const store = kb.repo!;
    store.put({ type: "gotcha", title: "Trap", body: "- old" }, T(0));
    addFeedback(store, { outcome: "wrong", id: "gotcha-trap", note: "no longer true" }, T(1));
    expect([...needsCheck(store).keys()]).toEqual(["gotcha-trap"]);
    expect(renderMap(store)).toContain("- gotcha-trap: Trap [NEEDS CHECK]");
    expect(renderMap(store)).toContain("1 need check");
    expect(headline(store, store.load()[0])).toContain("[NEEDS CHECK]");
    expect(renderStale(store)).toContain("gotcha-trap");

    store.put({ type: "gotcha", title: "Trap", body: "- corrected" }, T(2)); // an update clears it
    expect(needsCheck(store).size).toBe(0);

    addFeedback(store, { outcome: "wrong", id: "gotcha-trap" }, T(3));
    expect(needsCheck(store).size).toBe(1);
    addFeedback(store, { outcome: "useful", id: "gotcha-trap" }, T(4));
    expect(needsCheck(store).size).toBe(0);
  });

  test("dead ends are listed in kb_map, deduplicated, and cleared by a later useful", () => {
    const store = openKb(sb.repo).repo!;
    addFeedback(store, { outcome: "dead_end", query: "How to  deploy?", note: "nothing about deploys" }, T(1));
    addFeedback(store, { outcome: "dead_end", query: "how to deploy?" }, T(2));
    addFeedback(store, { outcome: "dead_end", query: "auth flow" }, T(3));
    const list = deadEnds(store);
    expect(list.map((d) => [d.query, d.count])).toEqual([["auth flow", 1], ["how to deploy?", 2]]);
    expect(renderMap(store)).toContain('## known dead ends (2)\n- "auth flow"\n- "how to deploy?" (2x): nothing about deploys');
    addFeedback(store, { outcome: "useful", query: "auth flow" }, T(4));
    expect(deadEnds(store).map((d) => d.query)).toEqual(["how to deploy?"]);
    expect(queryKey("  A   B ")).toBe("a b");
    expect(renderDeadEnds([])).toBe("");
  });

  test("validation: needs id or query, wrong needs an existing id, unknown outcome", () => {
    const store = openKb(sb.repo).repo!;
    expect(() => addFeedback(store, { outcome: "useful" })).toThrow(/id or a query/);
    expect(() => addFeedback(store, { outcome: "wrong", query: "x" })).toThrow(/needs the id/);
    expect(() => addFeedback(store, { outcome: "wrong", id: "nope" })).toThrow(/no entry/);
    expect(() => addFeedback(store, { outcome: "bad" as never, id: "x" })).toThrow(/outcome must be/);
  });

  test("file is append-only jsonl, committed with merge=union, and bad lines are skipped", () => {
    const store = openKb(sb.repo).repo!;
    store.put({ type: "note", title: "A", body: "- a" });
    addFeedback(store, { outcome: "useful", id: "note-a" });
    expect(readFileSync(join(store.dir, ".gitattributes"), "utf8")).toContain("feedback.jsonl merge=union");
    expect(readFileSync(join(store.dir, ".gitattributes"), "utf8")).toContain("kb.jsonl merge=union");
    require("node:fs").appendFileSync(feedbackFile(store), "not json\n");
    expect(loadFeedback(store)).toHaveLength(1);
    expect(readFileSync(join(store.dir, ".gitignore"), "utf8")).not.toContain("feedback");
  });

  test("recordFeedback picks the store holding the id, repo first; query-only goes to the repo KB", () => {
    const kb = openKb(sb.repo);
    kb.global.put({ type: "lesson", title: "G", body: "- g" });
    const g = recordFeedback(kb, { outcome: "wrong", id: "lesson-g" });
    expect(g.store.scope).toBe("global");
    const q = recordFeedback(kb, { outcome: "dead_end", query: "zzz" });
    expect(q.store.scope).toBe("repo");
    expect(existsSync(feedbackFile(kb.repo!))).toBe(true);
    expect(() => recordFeedback(kb, { outcome: "wrong", id: "missing" })).toThrow(/no entry/);
  });
});
