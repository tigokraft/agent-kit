import type { Provider } from "../types.ts";
import { agyProvider } from "./agy.ts";
import { claudeProvider } from "./claude.ts";
import { codexProvider } from "./codex.ts";
import { copilotProvider } from "./copilot.ts";
import { geminiProvider } from "./gemini.ts";
import { opencodeProvider } from "./opencode.ts";

export { agyProvider } from "./agy.ts";
export { claudeProvider } from "./claude.ts";
export { codexProvider } from "./codex.ts";
export { copilotProvider } from "./copilot.ts";
export { geminiProvider } from "./gemini.ts";
export { opencodeProvider } from "./opencode.ts";
export { DEFAULT_TIMEOUT_S, isEnoent, spawnProcess, type SpawnError, type SpawnOptions, type SpawnResult } from "./spawn.ts";

export const providers: Record<string, Provider> = {
  agy: agyProvider,
  claude: claudeProvider,
  copilot: copilotProvider,
  gemini: geminiProvider,
  codex: codexProvider,
  opencode: opencodeProvider,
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
