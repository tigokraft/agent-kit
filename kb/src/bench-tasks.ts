// The 10 lookup tasks of the phase 6 benchmark: 5 on agent-kit, 5 on a real web repo (web-builder).
import { join } from "node:path";
import type { Task } from "./bench.ts";

const KIT = join(import.meta.dir, "../..");
export const WEB_REPO = process.env.BENCH_WEB_REPO || join(KIT, "..", "web-builder");

export const TASKS: Task[] = [
  { id: "kit-def-resolveChain", repo: KIT, kind: "def", target: "resolveChain", expect: ["kb/src/workers/config.ts"], question: "Where is resolveChain defined and what does it do?" },
  { id: "kit-callers-defaultProvider", repo: KIT, kind: "callers", target: "defaultProvider", expect: ["bin/work-run-lib.ts"], question: "What calls defaultProvider?" },
  { id: "kit-outline-work-run-lib", repo: KIT, kind: "outline", target: "saveStep", file: "bin/work-run-lib.ts", expect: ["saveStep"], question: "What is in work-run-lib.ts (structure)?" },
  { id: "kit-importers-config", repo: KIT, kind: "importers", target: "kb/src/workers/config.ts", expect: ["bin/work-run-lib.ts", "kb/src/ops.ts"], question: "Which files import workers/config.ts?" },
  { id: "kit-concept-cooldown", repo: KIT, kind: "concept", target: "quota cool-down provider", expect: ["runs.ts"], question: "Where is the provider quota cool-down handled?" },
  { id: "web-def-parseCssColor", repo: WEB_REPO, kind: "def", target: "parseCssColor", expect: ["packages/mcp/src/capture/analyze.ts"], question: "Where is parseCssColor defined?" },
  { id: "web-callers-rgbToOklab", repo: WEB_REPO, kind: "callers", target: "rgbToOklab", expect: ["packages/mcp/src/capture/suggest.ts"], question: "What calls rgbToOklab?" },
  { id: "web-outline-server", repo: WEB_REPO, kind: "outline", target: "deepMerge", file: "packages/mcp/src/server.ts", expect: ["deepMerge"], question: "What is in the 4800-line packages/mcp/src/server.ts (structure)?" },
  { id: "web-importers-guardrails-hash", repo: WEB_REPO, kind: "importers", target: "packages/mcp/src/guardrails-hash.ts", expect: ["packages/mcp/src/history.ts", "packages/mcp/src/http.ts"], question: "Which files import guardrails-hash?" },
  { id: "web-concept-motion", repo: WEB_REPO, kind: "concept", target: "motion curves spring", expect: ["motion"], question: "Where do the motion curves live?" },
];
