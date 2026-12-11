#!/usr/bin/env bun
// Runs a brief through a configured worker provider and prints a compact report for the orchestrator.
//   work-run [--provider p] [--model m] [--effort e] [--mode code|review|extract] [--kind k] [--dir path] [--worktree name] [--continue id] [--timeout s] [--test "cmd"] [--fallback p1,p2] [--force] < brief
//   work-run --suggest KIND [--mode m]
//   work-run --detect | --steps | --runs [n] | --probe [provider]
//   echo "pass" | work-run --check STEP   (verdict: pass or "fail: why" -> .orchestrate/STEP/check.md)
//   work-run ... --step STEP (saves brief.md and report.md under .orchestrate/STEP)
// Exit codes: 0 ok · 1 failed · 2 usage error · 3 cooling down or unavailable.
import { readFileSync } from "node:fs";
import { run } from "./work-run-lib.ts";

const args = process.argv.slice(2);
const isInfo = args.includes("--detect") || args.includes("--suggest") || args.includes("--runs") || args.includes("--steps") || args.includes("--probe");

if (args.includes("--help") || args.includes("-h") || (!isInfo && process.stdin.isTTY)) {
  console.log(readFileSync(import.meta.path, "utf8").split("\n").slice(1, 12).join("\n"));
  process.exit(2);
}

const brief = isInfo ? "" : (await Bun.stdin.text()).trim();
const { code, stdout, stderr } = await run(args, brief, process.env);
if (stdout) console.log(stdout);
if (stderr) console.error(stderr);
process.exit(code);
