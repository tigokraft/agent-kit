import type { Provider } from "../types.ts";
import { agyProvider } from "./agy.ts";
import { claudeProvider } from "./claude.ts";

export { agyProvider } from "./agy.ts";
export { claudeProvider } from "./claude.ts";
export { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess, type SpawnError, type SpawnOptions, type SpawnResult } from "./spawn.ts";

export const providers: Record<string, Provider> = {
  agy: agyProvider,
  claude: claudeProvider,
};

export function getProvider(name: string): Provider {
  if (Object.hasOwn(providers, name)) return providers[name];
  const known = Object.keys(providers).join(", ");
  throw new Error(`Unknown provider "${name}". Known providers: ${known}`);
}

export async function detectAll(): Promise<Array<{ name: string; available: boolean; version?: string }>> {
  return Promise.all(
    Object.values(providers).map(async (p) => ({
      name: p.name,
      ...(await p.detect()),
    })),
  );
}
