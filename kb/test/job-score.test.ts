import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmp, write } from "./helpers.ts";

const BIN = join(import.meta.dir, "../../bin");

const rates = (input: number, cache_read: number, w5: number, w1: number, output: number) => ({
  source: "test", date: "2026-01-01", input, cache_read, cache_write_5m: w5, cache_write_1h: w1, output,
});

/** One logged reply, `minute` minutes into an hour that lies a little in the past. */
const T0 = Date.now() - 3600_000;
const at = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
function reply(id: string, model: string, minute: number, input: number, read: number, w5: number, w1: number, output: number) {
  const usage = {
    input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: w5 + w1,
    cache_creation: { ephemeral_1h_input_tokens: w1 }, output_tokens: output,
  };
  return { type: "assistant", timestamp: at(minute), message: { id, model, usage } };
}
const resume = { type: "user", origin: { kind: "coordinator" }, message: { content: "next task" } };

/** Made-up logs and a price file in a temp dir. Model m-a: 1, 0.5, 2, 4, 8 per million. Model m-b: 10 for every kind. */
function world(agents: Record<string, object[]>) {
  const dir = tmp();
  for (const [id, lines] of Object.entries(agents)) {
    const base = join(dir, "logs/p/session/subagents", `agent-${id}`);
    write(`${base}.jsonl`, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    write(`${base}.meta.json`, JSON.stringify({ description: `work of ${id}`, agentType: "coder" }));
  }
  const prices = join(dir, "prices.json");
  write(prices, JSON.stringify({ models: { "m-a": rates(1, 0.5, 2, 4, 8), "m-b": rates(10, 10, 10, 10, 10) } }));
  const env = {
    ...process.env, JOB_SCORE_LOGS: join(dir, "logs"), JOB_SCORE_PRICES: prices,
    JOB_SCORE_LEDGER: join(dir, "jobs.jsonl"),
  };
  const run = (...args: string[]) => spawnSync("bun", [join(BIN, "job-score.ts"), ...args], { env, encoding: "utf8" });
  const add = (job: string, ...agent: string[]) =>
    run("add", job, ...agent.flatMap((a) => ["--agent", a]), "--kind", "code",
      "--tests-kept", "3", "--tests-changed", "1", "--rounds", "2", "--lines", "40");
  return { dir, prices, env, run, add };
}

const MILLION = 1_000_000;

describe("job-score", () => {
  test("a job with two models is priced per model and token kind", () => {
    const w = world({
      // 1*1 + 2*0.5 + 3*2 + 4*4 + 5*8 = 64 dollars over 6 minutes
      aaa1: [reply("r1", "m-a", 0, MILLION, 0, 0, 0, 0), reply("r2", "m-a", 6, 0, 2 * MILLION, 3 * MILLION, 4 * MILLION, 5 * MILLION)],
      // 0.1M * 10 = 1 dollar
      bbb2: [reply("r3", "m-b", 0, 100_000, 0, 0, 0, 0)],
    });
    expect(w.add("j1", "aaa1", "bbb2").status).toBe(0);
    const r = w.run("report");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("j1  code  cost $65.0000  minutes 6.0  tests-kept 3  tests-changed 1  rounds 2  lines 40");
    expect(r.stdout).toContain("m-a  input 1000000  cache-read 2000000  write-5m 3000000  write-1h 4000000  output 5000000");
    expect(r.stdout).toContain("m-b  input 100000  cache-read 0");
    expect(r.stdout).toContain("code: 1 jobs, too few jobs to compare");
  });

  test("an agent in two jobs is split by its shares, and shares over 1 are refused", () => {
    const w = world({ aaa1: [reply("r1", "m-a", 0, 8 * MILLION, 0, 0, 0, 0)] });
    expect(w.add("j1", "aaa1@0.75").status).toBe(0);
    const over = w.add("j2", "aaa1@0.5");
    expect(over.status).toBe(1);
    expect(over.stderr).toContain("over 1");
    expect(w.add("j2", "aaa1@0.25").status).toBe(0);
    expect(readFileSync(w.env.JOB_SCORE_LEDGER, "utf8").trim().split("\n")).toHaveLength(2);
    const out = w.run("report").stdout;
    expect(out).toContain("j1  code  cost $6.0000");
    expect(out).toContain("j2  code  cost $2.0000");
    expect(out).toContain("in no job (tokens of the last 7d):\nnone");
  });

  test("a resumed agent has parts, split at each new message of the orchestrator", () => {
    const note = { type: "attachment", attachment: { type: "queued_command", origin: { kind: "coordinator" } } };
    const w = world({
      aaa1: [reply("r1", "m-a", 0, 10, 100, 20, 0, 1), note, reply("r2", "m-a", 1, 30, 0, 0, 0, 2),
        resume, reply("r3", "m-a", 30, 5, 500, 0, 7, 3)],
    });
    const r = spawnSync("python3", [join(BIN, "claude-usage"), "--root", w.env.JOB_SCORE_LOGS, "--json", "--agent", "aaa"], { encoding: "utf8" });
    const [agent] = JSON.parse(r.stdout);
    expect(agent).toMatchObject({
      id: "aaa1", description: "work of aaa1", type: "coder", model: "m-a",
      first_context: 130, largest_context: 512, input: 45, cache_read: 600, cache_write_5m: 20, cache_write_1h: 7,
      output: 6, replies: 3, first: at(0).replace("Z", "000+00:00"), last: at(30).replace("Z", "000+00:00"),
    });
    // weighted: 45 + 1.25*20 + 2*7 + 0.1*600 + 5*6
    expect(agent.weighted).toBe(174);
    expect(agent.parts.map((p: any) => [p.part, p.input, p.output, p.replies])).toEqual([[1, 40, 3, 2], [2, 5, 3, 1]]);
  });

  test("a worker or part in no job is listed with its cost", () => {
    const w = world({
      aaa1: [reply("r1", "m-a", 0, MILLION, 0, 0, 0, 0), resume, reply("r2", "m-a", 2, 3 * MILLION, 0, 0, 0, 0)],
      bbb2: [reply("r3", "m-b", 0, 200_000, 0, 0, 0, 0)],
    });
    expect(w.add("j1", "aaa1:1").status).toBe(0);
    const out = w.run("report").stdout;
    expect(out).toContain("j1  code  cost $1.0000");
    expect(out).toContain("aaa1  coder  cost $3.0000  only part 2  work of aaa1");
    expect(out).toContain("bbb2  coder  cost $2.0000  work of bbb2");
    expect(out).toContain("total in no job: cost $5.0000");
  });

  test("a missing price is an error, not zero", () => {
    const w = world({ aaa1: [reply("r1", "m-new", 0, 1234, 0, 0, 0, 0)] });
    expect(w.add("j1", "aaa1").status).toBe(0);
    const r = w.run("report");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no price for m-new");
    expect(r.stdout).toContain("j1  code  cost no price");
    expect(r.stdout).toContain("m-new  input 1234");
    expect(r.stdout).not.toContain("$0.0000");
  });

  test("repeated log lines of one reply are counted once", () => {
    const line = reply("r1", "m-a", 0, MILLION, 0, 0, 0, 0);
    const w = world({ aaa1: [line, line, line] });
    expect(w.add("j1", "aaa1").status).toBe(0);
    expect(w.run("report").stdout).toContain("j1  code  cost $1.0000");
  });
});
