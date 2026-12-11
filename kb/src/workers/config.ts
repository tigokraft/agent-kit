// Worker provider config: which providers this machine/repo uses, so nothing hard-codes one vendor.
// Resolution order everywhere: explicit flag > config file > first installed provider (registry order).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { kbHome } from "../store.ts";
import { providers } from "./providers/index.ts";

export interface WorkerConfig {
  /** Providers allowed to run work. Omitted: every installed provider. */
  enabled?: string[];
  /** Primary provider for `work-run` and `kb` when none is passed. */
  default?: string;
  /** Providers tried, in order, when the primary reports quota/unavailable/auth. */
  fallback?: string[];
}

export interface LoadedConfig {
  config: WorkerConfig;
  warnings: string[];
}

export function configPath(): string {
  return join(kbHome(), "workers", "config.json");
}

/** Repo override: `.kb/workers-config.json` (`.kb/workers.json` is the catalog override). */
export function repoConfigPath(repoRoot: string): string {
  return join(repoRoot, ".kb", "workers-config.json");
}

function names(v: unknown, file: string, key: string, warnings: string[]): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) {
    warnings.push(`${file}: "${key}" must be an array of provider names`);
    return undefined;
  }
  const out = v.map((x: string) => x.trim());
  const bad = out.filter((n) => !Object.hasOwn(providers, n));
  if (bad.length) warnings.push(`${file}: unknown provider(s) in "${key}": ${bad.join(", ")}`);
  return out.filter((n) => Object.hasOwn(providers, n));
}

function readOne(file: string, warnings: string[]): WorkerConfig {
  if (!existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    warnings.push(`${file}: invalid JSON (${(e as Error).message})`);
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(`${file}: expected a JSON object`);
    return {};
  }
  const o = raw as Record<string, unknown>;
  const out: WorkerConfig = {};
  const enabled = names(o.enabled, file, "enabled", warnings);
  if (enabled) out.enabled = enabled;
  const fallback = names(o.fallback, file, "fallback", warnings);
  if (fallback) out.fallback = fallback;
  if (o.default !== undefined) {
    if (typeof o.default === "string" && Object.hasOwn(providers, o.default.trim())) out.default = o.default.trim();
    else warnings.push(`${file}: "default" must be one of: ${Object.keys(providers).join(", ")}`);
  }
  return out;
}

/** Global config merged with the repo override (repo keys win). Missing files are fine. */
export function loadConfig(repoRoot?: string): LoadedConfig {
  const warnings: string[] = [];
  const config: WorkerConfig = { ...readOne(configPath(), warnings) };
  if (repoRoot) Object.assign(config, readOne(repoConfigPath(repoRoot), warnings));
  return { config, warnings };
}

/** Synchronous "is the CLI on PATH" check (no process spawn); honours the per-provider *_BIN override. */
export function isInstalled(name: string): boolean {
  if (!Object.hasOwn(providers, name)) return false;
  const bin = providers[name].bin();
  if (bin.includes("/")) return existsSync(bin);
  return Bun.which(bin) !== null;
}

function allowed(name: string, config: WorkerConfig): boolean {
  return !config.enabled || config.enabled.includes(name);
}

export const NO_PROVIDER_MESSAGE =
  "no worker provider is available: install one of " +
  Object.keys(providers).join(", ") +
  " or set one in " +
  "$KB_HOME/workers/config.json ({\"default\": \"<provider>\"})";

/** Primary provider: config default, else the first enabled provider that is installed. Throws when there is none. */
export function defaultProvider(repoRoot?: string): string {
  const { config } = loadConfig(repoRoot);
  if (config.default && allowed(config.default, config)) return config.default;
  const first = Object.keys(providers).find((n) => allowed(n, config) && isInstalled(n));
  if (!first) throw new Error(NO_PROVIDER_MESSAGE);
  return first;
}

/** Configured fallback providers (never the primary, only enabled ones); empty when none is configured. */
export function defaultFallback(primary: string, repoRoot?: string): string[] {
  const { config } = loadConfig(repoRoot);
  return (config.fallback ?? []).filter((n) => n !== primary && allowed(n, config));
}

/** Provider chain for kb operations: explicit list, else [default, ...configured fallback]. */
export function resolveChain(explicit?: string[], repoRoot?: string): string[] {
  if (explicit?.length) return explicit;
  const primary = defaultProvider(repoRoot);
  return [primary, ...defaultFallback(primary, repoRoot)];
}
