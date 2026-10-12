#!/usr/bin/env bun
// Runs a brief through headless Antigravity (agy) and prints a compact report for the orchestrator.
//   agy-run [--model m] [--dir path] [--worktree name] [--continue <conversation_id>] [--timeout s] < brief
//   agy-run --review [--base ref] [--no-diff] < what-to-review
// Exit codes: 0 ok · 1 agy failed (fall back to the coder subagent) · 2 usage error.
import { readFileSync } from "node:fs";
import { run } from "./agy-run-lib.ts";

if (process.argv.includes("--help") || process.argv.includes("-h") || process.stdin.isTTY) {
  console.log(readFileSync(import.meta.path, "utf8").split("\n").slice(1, 5).join("\n"));
  process.exit(2);
}

const { code, stdout, stderr } = await run(process.argv.slice(2), (await Bun.stdin.text()).trim(), process.env);
if (stdout) console.log(stdout);
if (stderr) console.error(stderr);
process.exit(code);
