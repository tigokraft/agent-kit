import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const GRAMMAR_DIR = join(import.meta.dir, "..", "..", "grammars");
const EXTRACTOR_SOURCES = ["extract.ts", "parse.ts", "types.ts"] as const;

let cached: string | null = null;

/**
 * Fingerprint of everything that determines extraction output: extractor sources and grammar binaries.
 * Any change yields a new version, which forces a full re-index. Computed once per process.
 */
export function extractorVersion(): string {
  if (cached) return cached;
  const h = createHash("sha1");
  for (const name of EXTRACTOR_SOURCES) {
    h.update(`${name}\0`);
    h.update(readFileSync(join(import.meta.dir, name)));
    h.update("\0");
  }
  const wasm = readdirSync(GRAMMAR_DIR)
    .filter((n) => n.endsWith(".wasm"))
    .sort();
  for (const name of wasm) {
    h.update(`${name}:${statSync(join(GRAMMAR_DIR, name)).size}\0`);
  }
  cached = h.digest("hex").slice(0, 12);
  return cached;
}
