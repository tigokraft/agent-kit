#!/usr/bin/env bun
// Proves one piece of a split task is really done. Read-only: never edits files or changes git state.
//   piece-gate --piece NAME --base REF --allow PATH [--allow PATH...] [--test-file PATH...] --tests N [--unfinished REGEX] [--signature REGEX] -- TEST COMMAND
// Paths are relative to the repo root. Checks, stopping at the first failure:
//   tree clean, changes in scope, signatures kept, piece finished, >= N tests passed.
// A --test-file may lose "piece: NAME" lines that hold no code. Any other change to it (edit, addition, deletion) is not
// a failure but needs a reviewer: the result is "GATE review" with the file and its added/removed line counts.
// --tests reads the output of cargo test and bun test; no count found is a failure.
// Exit codes: 0 pass, no test changed · 1 fail · 2 usage error · 3 review: all checks pass, tests changed.
import { readFileSync } from "node:fs";
import { run } from "./piece-gate-lib.ts";

const args = process.argv.slice(2);
const own = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;

if (own.includes("--help") || own.includes("-h")) {
  console.log(readFileSync(import.meta.path, "utf8").split("\n").slice(1, 9).join("\n"));
  process.exit(2);
}

const { code, stdout, stderr } = run(args, process.cwd(), process.env);
if (stdout) console.log(stdout);
if (stderr) console.error(stderr);
process.exit(code);
