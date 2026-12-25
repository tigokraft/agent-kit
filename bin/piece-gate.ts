#!/usr/bin/env bun
// Proves one piece of a split task is really done. Never edits files or changes git state; writes only under <git dir>/gate.
//   piece-gate --piece NAME --base REF --allow PATH [--allow PATH...] [--test-file PATH...] --tests N [--unfinished REGEX] [--signature REGEX] -- TEST COMMAND
//   piece-gate --suite --base REF --tests N [--known-failing NAME...] [--ignore-markers PATH...] -- TEST COMMAND
// Paths are relative to the repo root. Checks, stopping at the first failure:
//   tree clean, changes in scope, signatures kept, piece finished, >= N tests passed.
//   After the tests: HEAD and tree unchanged, and any "REMOTE name=NAME tree=HASH" output line names HEAD's tree.
// The command gets PIECE_GATE_EVIDENCE, a file: a remote runner that appends its REMOTE line there is checked even if filtered.
// A --test-file may lose "piece: NAME" lines that hold no code. Any other change to it (edit, addition, deletion) is not
// a failure but needs a reviewer: the result is "GATE review" with the file and its added/removed line counts.
// --suite checks a whole branch: no scope or signature check; any "piece: x" or todo!/unimplemented! line in a tracked
// file outside .kb/ fails, except in an --ignore-markers file (one tracked file each), where they are counted.
// Only the --known-failing tests may fail; cargo then needs --no-fail-fast.
// --tests reads the output of cargo test and bun test; no count found is a failure.
// Every pass, review and fail writes <git common dir>/gate/<time>-<piece>.json, with the test log beside it.
// Exit codes: 0 pass, no test changed · 1 fail · 2 usage error · 3 review: all checks pass, tests changed
//   · 4 pass with --known-failing, whether or not one of them failed.
import { readFileSync } from "node:fs";
import { run } from "./piece-gate-lib.ts";

const args = process.argv.slice(2);
const own = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;

if (own.includes("--help") || own.includes("-h")) {
  console.log(readFileSync(import.meta.path, "utf8").split("\n").slice(1, 17).join("\n"));
  process.exit(2);
}

const { code, stdout, stderr } = run(args, process.cwd(), process.env);
if (stdout) console.log(stdout);
if (stderr) console.error(stderr);
process.exit(code);
