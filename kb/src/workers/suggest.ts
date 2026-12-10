import type { CatalogEntry } from "./catalog.ts";
import { getProvider } from "./providers/index.ts";
import { healthOf, type ProviderHealth, type RunRecord } from "./runs.ts";
import type { Capabilities, Mode } from "./types.ts";

export const SHELL_PREFERENCE_BONUS = 25;

export interface SuggestOptions {
  mode?: Mode;
  catalog: readonly CatalogEntry[];
  runs: readonly RunRecord[];
  available: Record<string, boolean> | Map<string, boolean>;
  now?: Date;
}

export interface SuggestOption {
  entry: CatalogEntry;
  score: number;
  reason: string;
}

export interface ExcludedProvider {
  provider: string;
  state: "cooling" | "blocked";
  reason: string;
}

export interface SuggestResult {
  options: SuggestOption[];
  excluded: ExcludedProvider[];
}

function isAvailable(available: Record<string, boolean> | Map<string, boolean>, provider: string): boolean {
  if (available instanceof Map) return available.get(provider) === true;
  return Object.hasOwn(available, provider) && available[provider] === true;
}

function round1(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

function nonNegFinite(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function finiteOrZero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function median(values: number[]): number {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return 0;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function formatExcludedReason(health: ProviderHealth): string {
  if (health.state === "cooling") {
    if (health.until && health.reason) return `until ${health.until} (${health.reason})`;
    if (health.until) return `until ${health.until}`;
    return health.reason ?? "quota";
  }
  return health.reason ?? "blocked";
}

/**
 * Filter and rank catalog entries for a given task kind and mode, also reporting excluded cooling/blocked providers.
 */
export function suggest(kind: string, opts: SuggestOptions): SuggestResult {
  const mode: Mode = opts.mode ?? "code";
  const now = opts.now ?? new Date();
  const preferShell = kind === "test" || kind === "debug";
  const out: SuggestOption[] = [];
  const excludedMap = new Map<string, ExcludedProvider>();
  const healthCache = new Map<string, ProviderHealth>();

  const getHealth = (provider: string): ProviderHealth => {
    let h = healthCache.get(provider);
    if (!h) {
      h = healthOf(provider, opts.runs, now);
      healthCache.set(provider, h);
    }
    return h;
  };

  for (const entry of opts.catalog) {
    if (!entry.kinds.includes(kind)) continue;
    if (!isAvailable(opts.available, entry.provider)) continue;

    let caps: Capabilities;
    try {
      caps = getProvider(entry.provider).capabilities;
    } catch {
      continue;
    }

    if (mode === "code" && !caps.edits) continue;

    const health = getHealth(entry.provider);
    if (health.state === "cooling" || health.state === "blocked") {
      if (!excludedMap.has(entry.provider)) {
        excludedMap.set(entry.provider, {
          provider: entry.provider,
          state: health.state,
          reason: formatExcludedReason(health),
        });
      }
      continue;
    }

    const matching = opts.runs
      .filter((r) => r.kind === kind && r.provider === entry.provider && r.model === entry.model)
      .map((r, idx) => ({ r, idx, ms: Date.parse(r.ts) }))
      .sort((a, b) => {
        const ams = Number.isFinite(a.ms) ? a.ms : -Infinity;
        const bms = Number.isFinite(b.ms) ? b.ms : -Infinity;
        if (bms !== ams) return bms - ams;
        return a.idx - b.idx;
      })
      .slice(0, 20)
      .map((x) => x.r);

    const priorityScore = finiteOrZero(entry.priority) * 10;
    const costBonus = entry.cost === "cheap" ? 10 : entry.cost === "medium" ? 0 : -10;
    const shellBonus = preferShell && caps.shell ? SHELL_PREFERENCE_BONUS : 0;

    let rateScore: number;
    let durationPenalty: number;
    let fixupPenalty: number;
    let rateReason: string;
    let durReason: string;
    let fixReason: string;

    if (matching.length === 0) {
      rateScore = 15;
      durationPenalty = 0;
      fixupPenalty = 0;
      rateReason = "rate +15 (no history)";
      durReason = "dur -0";
      fixReason = "fix -0";
    } else {
      const okCount = matching.filter((r) => r.status === "ok").length;
      rateScore = round1((okCount / matching.length) * 30);
      const medDur = median(matching.map((r) => nonNegFinite(r.durationS)));
      durationPenalty = round1(medDur / 60);
      const avgFixups = matching.reduce((sum, r) => sum + nonNegFinite(r.fixups), 0) / matching.length;
      fixupPenalty = round1(avgFixups * 5);
      rateReason = `rate +${rateScore} (${okCount}/${matching.length})`;
      durReason = `dur -${durationPenalty} (${round1(medDur)}s)`;
      fixReason = `fix -${fixupPenalty} (${round1(avgFixups)} avg)`;
    }

    const score = round1(priorityScore + rateScore - durationPenalty - fixupPenalty + costBonus + shellBonus);
    const costReason = costBonus >= 0 ? `cost +${costBonus}` : `cost ${costBonus}`;
    const parts = [`prio +${priorityScore}`, rateReason, durReason, fixReason, costReason];
    if (shellBonus > 0) parts.push(`shell +${shellBonus}`);

    out.push({
      entry,
      score,
      reason: parts.join(", "),
    });
  }

  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const bp = finiteOrZero(b.entry.priority);
    const ap = finiteOrZero(a.entry.priority);
    if (bp !== ap) return bp - ap;
    return a.entry.id.localeCompare(b.entry.id);
  });

  return { options: out, excluded: [...excludedMap.values()] };
}
