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

function finiteNumber(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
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
        const raw = parsed as Record<string, unknown>;
        records.push({
          ...(raw as unknown as RunRecord),
          durationS: finiteNumber(raw.durationS),
          tokensIn: finiteNumber(raw.tokensIn),
          tokensOut: finiteNumber(raw.tokensOut),
          changedFiles: finiteNumber(raw.changedFiles),
          fixups: finiteNumber(raw.fixups),
        });
      }
    } catch {}
  }
  records.reverse();
  if (limit === undefined) return records;
  return records.slice(0, Math.max(0, limit));
}

export type ProviderHealthState = "ok" | "cooling" | "blocked" | "unknown";

export interface ProviderHealth {
  state: ProviderHealthState;
  until?: string;
  reason?: string;
}

/** Latest quota run for a provider, unless a later ok run shows the quota is back. */
function latestQuotaRun(
  runs: readonly RunRecord[],
  provider: string,
): { run: RunRecord; ms: number } | null {
  let best: { run: RunRecord; ms: number } | null = null;
  let lastOkMs = -Infinity;
  for (const run of runs) {
    if (run.provider !== provider) continue;
    const ms = Date.parse(run.ts);
    if (!Number.isFinite(ms)) continue;
    if (run.status === "ok" && ms > lastOkMs) lastOkMs = ms;
    if (run.status === "quota" && (!best || ms > best.ms)) best = { run, ms };
  }
  return best && best.ms > lastOkMs ? best : null;
}

/** Compute cool-down expiry for a provider from an in-memory run list, or null when not cooling down. */
export function cooldownUntilFromRuns(
  runs: readonly RunRecord[],
  provider: string,
  now: Date = new Date(),
): Date | null {
  const latest = latestQuotaRun(runs, provider);
  if (!latest) return null;
  const expiryMs = latest.ms + COOLDOWN_MINUTES * 60_000;
  return now.getTime() < expiryMs ? new Date(expiryMs) : null;
}

/** If the provider's latest quota-status run is less than COOLDOWN_MINUTES old, return its expiry; else null. */
export function cooldownUntil(provider: string, now: Date = new Date()): Date | null {
  return cooldownUntilFromRuns(readRuns(), provider, now);
}

/** Compute current health state for a provider from recorded runs. */
export function healthOf(
  provider: string,
  runs: readonly RunRecord[] = readRuns(),
  now: Date = new Date(),
): ProviderHealth {
  let latest: RunRecord | null = null;
  let latestMs = -Infinity;
  for (const run of runs) {
    if (run.provider !== provider) continue;
    const parsed = Date.parse(run.ts);
    const ms = Number.isFinite(parsed) ? parsed : -Infinity;
    if (!latest || ms > latestMs) {
      latest = run;
      latestMs = ms;
    }
  }

  if (latest && (latest.status === "auth" || latest.status === "unavailable")) {
    return {
      state: "blocked",
      ...(latest.note ? { reason: latest.note } : {}),
    };
  }

  const quota = latestQuotaRun(runs, provider);
  if (quota) {
    const expiryMs = quota.ms + COOLDOWN_MINUTES * 60_000;
    if (now.getTime() < expiryMs) {
      return {
        state: "cooling",
        until: new Date(expiryMs).toISOString(),
        ...(quota.run.note ? { reason: quota.run.note } : {}),
      };
    }
  }

  if (!latest) return { state: "unknown" };
  if (latest.status === "ok") return { state: "ok" };
  return { state: "unknown" };
}
