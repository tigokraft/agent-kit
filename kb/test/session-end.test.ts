import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractCommand, main } from "../src/hook-session-end.ts";
import { tmp } from "./helpers.ts";

test("extractCommand runs kb extract on the transcript", () => {
  const cmd = extractCommand("/t/x.jsonl");
  expect(cmd.slice(-2)).toEqual(["extract", "/t/x.jsonl"]);
  expect(cmd.at(-3)).toEndWith("cli.ts");
});

test("main ignores bad input and missing transcripts", () => {
  expect(main("not json")).toBe(false);
  expect(main("{}")).toBe(false);
  expect(main(JSON.stringify({ transcript_path: "/nope/x.jsonl" }))).toBe(false);
});

test("main spawns the detached extract and logs to ~/.kb/logs/extract.log", async () => {
  const home = tmp();
  process.env.KB_HOME = home;
  process.env.KB_GLOBAL_DIR = join(home, "global");
  const t = join(home, "s.jsonl");
  writeFileSync(t, JSON.stringify({ type: "user", message: { role: "user", content: "only one" } }) + "\n");
  expect(main(JSON.stringify({ transcript_path: t, session_id: "s" }))).toBe(true);
  const log = join(home, "logs/extract.log");
  for (let i = 0; i < 100 && !(await Bun.file(log).exists() && (await Bun.file(log).text()).includes("skip")); i++) await Bun.sleep(100);
  expect(await Bun.file(log).text()).toMatch(/\[kb \d\d:\d\d:\d\d\] skip s\.jsonl: only 1 user turns/);
}, 15000);
