import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kbHome } from "../store.ts";
import type { Effort, Mode, RunStatus } from "./types.ts";

export const COOLDOWN_MINUTES = 30;

export interface RunRecord {
  ts: string;
  kind: string;
  provider: string;
  model: string;
  effort?: Effort;
  mode: Mode;
  status: RunStatus;
  durationS: number;
  tokensIn: number;
  tokensOut: number;
  changedFiles: number;
  fixups: number;
  repo?: string;
  note?: string;
}

export function runsPath(): string {
  return join(kbHome(), "workers", "runs.jsonl");
}

/** Append one run record to KB_HOME/workers/runs.jsonl, creating directories as needed. */
export function appendRun(record: RunRecord): void {
  const path = runsPath();
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n");
}

/** Read run records from KB_HOME/workers/runs.jsonl, newest first. */
export function readRuns(limit?: number): RunRecord[] {
  const path = runsPath();
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  const records: RunRecord[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed as RunRecord);
      }
    } catch {}
  }
  records.reverse();
  if (limit === undefined) return records;
  return records.slice(0, Math.max(0, limit));
}

/** Compute cool-down expiry for a provider from an in-memory run list, or null when not cooling down. */
export function cooldownUntilFromRuns(
  runs: readonly RunRecord[],
  provider: string,
  now: Date = new Date(),
): Date | null {
  let latestQuotaMs = -Infinity;
  for (const run of runs) {
    if (run.provider !== provider || run.status !== "quota") continue;
    const ms = Date.parse(run.ts);
    if (!Number.isFinite(ms)) continue;
    if (ms > latestQuotaMs) latestQuotaMs = ms;
  }
  if (!Number.isFinite(latestQuotaMs)) return null;
  const expiryMs = latestQuotaMs + COOLDOWN_MINUTES * 60_000;
  return now.getTime() < expiryMs ? new Date(expiryMs) : null;
}

/** If the provider's latest quota-status run is less than COOLDOWN_MINUTES old, return its expiry; else null. */
export function cooldownUntil(provider: string, now: Date = new Date()): Date | null {
  return cooldownUntilFromRuns(readRuns(), provider, now);
}
