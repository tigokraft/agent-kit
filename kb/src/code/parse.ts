import { join } from "node:path";
import { Language, Parser, Query } from "web-tree-sitter";
import type { Lang } from "./types.ts";

const GRAMMAR_DIR = join(import.meta.dir, "..", "..", "grammars");

const EXT: Record<string, Lang> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".go": "go", ".rs": "rust", ".svelte": "svelte", ".astro": "astro",
};

export function langOf(path: string): Lang | null {
  const i = path.lastIndexOf(".");
  if (i < 0 || path.lastIndexOf("/") > i) return null;
  return EXT[path.slice(i).toLowerCase()] ?? null;
}

let initP: Promise<void> | null = null;
const langs = new Map<Lang, Promise<Language>>();
const parsers = new Map<Lang, Parser>();
const queries = new Map<string, Query>();

export function init(): Promise<void> {
  return (initP ??= Parser.init());
}

export async function loadLanguage(lang: Lang): Promise<Language> {
  await init();
  let p = langs.get(lang);
  if (!p) langs.set(lang, (p = Language.load(join(GRAMMAR_DIR, `tree-sitter-${lang}.wasm`))));
  return p;
}

export async function getParser(lang: Lang): Promise<Parser> {
  const language = await loadLanguage(lang);
  let p = parsers.get(lang);
  if (!p) {
    p = new Parser();
    p.setLanguage(language);
    parsers.set(lang, p);
  }
  return p;
}

/** Compiled query cached per (lang, source). */
export async function getQuery(lang: Lang, source: string): Promise<Query> {
  const key = `${lang}\0${source}`;
  let q = queries.get(key);
  if (!q) queries.set(key, (q = new Query(await loadLanguage(lang), source)));
  return q;
}
