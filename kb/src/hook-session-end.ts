#!/usr/bin/env bun
// SessionEnd hook: extract lessons from the finished session in the background (`kb extract <transcript>`).
// Hooks only get a short time budget, so the work runs detached and logs to ~/.kb/logs/extract.log.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { kbHome } from "./store.ts";

export function extractCommand(transcript: string): string[] {
  return [process.execPath, join(import.meta.dir, "cli.ts"), "extract", transcript];
}

export function main(input: string): boolean {
  let data: { transcript_path?: string };
  try {
    data = JSON.parse(input);
  } catch {
    return false;
  }
  const transcript = data.transcript_path;
  if (!transcript || !existsSync(transcript)) return false;
  const logFile = join(kbHome(), "logs", "extract.log");
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  const [cmd, ...args] = extractCommand(transcript);
  spawn(cmd, args, { detached: true, stdio: ["ignore", fd, fd] }).unref();
  return true;
}

if (import.meta.main) {
  main(await Bun.stdin.text());
  process.exit(0);
}
