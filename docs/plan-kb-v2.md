# Plan: KB v2 — code index, multi-provider workers, steering

Status: planned 2026-12-09. Phases 0-4 done (4a steering hook 2026-12-11, 4b rules in skill, coder agent, installer and KB rules); 5 (`kb_feedback`) and 6 (benchmark) open. Decisions are recorded in the KB (`kb_search type=decision tags=kb-v2`).

## Why

Graphify (Graphify-Labs/graphify) claims large token savings for coding agents. Its saving does not come from the graph
picture but from five habits, which this plan brings into agent-kit without the graph, visuals or platform installers:

1. Agents ask precise questions (`def`, `callers`, `outline`) and get `file:line` answers, then read only those lines.
2. Every answer has a token budget, ranked, never a dump.
3. The structural index is deterministic (tree-sitter, no LLM), incremental by hash, so it is free and never stale.
4. Agents are steered to the index before Read/Grep, and the rule is copied into every worker brief.
5. Expensive understanding work (docs, summaries) is fanned out to parallel workers with strict contracts, caching,
   coverage checks and safe merges.

Our KB already holds the "why" (LLM summaries, decisions, gotchas). v2 adds the "where" (code index) and a
provider-agnostic worker layer, and joins them so one lookup answers both.

## Decisions (user, 2026-12-09)

| Topic | Decision |
| --- | --- |
| Parser | tree-sitter via `web-tree-sitter` in bun, prebuilt wasm grammars; regex outline fallback when a grammar fails |
| Languages v1 | TS/JS, Svelte/Astro (script/frontmatter blocks), Go, Rust. Later: Python, C/C++ |
| Hook | soft only: inject outline + KB note into context on Read/Grep of an indexed file; never block; capped per session |
| Workers | one adapter layer for all providers (agy, claude, copilot, gemini, codex, opencode); `agy-run` becomes `work-run --provider`; kb extraction uses the same layer |
| Providers v1 | agy + claude must work; copilot/gemini/codex/opencode adapters follow, tested with fake binaries until installed |
| Routing | the orchestrator chooses provider, model and effort per task, helped by a catalog and logged outcomes (`work-run --suggest`) |
| Feedback | `kb_feedback` marks entries/answers useful, wrong or dead end; wrong ones are flagged for re-check |
| Docs pass | docs (README, plans, ADRs, skills) are chunked and become arch/decision/convention entries linked to code, tagged extracted/inferred |
| Plan location | this file + KB decisions |

## Architecture

```
kb/src/
  store.ts            existing jsonl store + FTS (gains provenance fields)
  code/               NEW deterministic code index
    parse.ts          web-tree-sitter loader, grammar per extension, regex fallback
    extract.ts        per-file: defs, imports, call sites (with line ranges)
    index.ts          tables in index.db, sha1-keyed incremental refresh, queries
    budget.ts         ranking + token budget formatting (shared with kb_search)
  workers/            NEW provider-agnostic worker layer (replaces agy.ts and bin/agy-run-lib.ts internals)
    types.ts          Provider adapter interface + capabilities
    providers/        agy.ts claude.ts copilot.ts gemini.ts codex.ts opencode.ts
    catalog.ts        catalog loader (~/.kb/workers/catalog.json, repo override .kb/workers.json)
    runs.ts           run log (~/.kb/workers/runs.jsonl) + suggest()
    fanout.ts         chunking, parallel dispatch, chunk files, coverage check, merge, retry queue
  semantic.ts         NEW docs pass + file summaries on top of fanout.ts (replaces bootstrap internals)
hooks/kb-steer.ts     NEW PreToolUse Read/Grep/Bash hook (soft context injection)
bin/work-run.ts       NEW CLI (agy-run kept as a thin alias for compatibility)
```

### A. Code index (deterministic, from Graphify's AST pass)

- Per source file: definitions (name, kind, parent, line start/end, signature line), imports (raw + resolved repo path when
  resolvable), call sites (callee name, line, enclosing def). Stored in `index.db` tables `code_files(path, sha1)`,
  `code_defs`, `code_imports`, `code_calls`. Disposable, never committed.
- Refresh is lazy and incremental: before any code query, files whose sha1 changed are re-parsed; deleted files are
  pruned; unchanged files are untouched. No LLM, no hook needed for freshness.
- Provenance: defs/imports are `extracted`; call resolution by name is `inferred` with a discrete score
  (unique name match 0.95, same-file 0.85, ambiguous across files 0.55, else `ambiguous`).
- Guards (Graphify Step 4): an index refresh that would drop more than half of the indexed defs without matching file
  deletions aborts and keeps the old rows (shrink guard); a parse error keeps the file's previous rows and logs it.

New MCP tools / CLI commands, all `file:line` terse with a token budget (default 2000 tokens, `budget` param):

| Tool | Returns |
| --- | --- |
| `kb_outline(path)` | defs of a file with line ranges and signatures + the file's KB note title/body |
| `kb_def(name)` | where a symbol is defined, signature, the KB note of that file |
| `kb_callers(name, depth=1..3)` / `kb_callees(name)` | call sites with enclosing def and confidence; `callers` also runs a literal `rg -w` cross-check so agents do not grep again |
| `kb_importers(path)` / `kb_imports(path)` | import edges |
| `kb_section(heading)` | the text of a markdown section without opening the file |

`kb_search` gains symbol hits (defs) next to notes, and on zero hits returns the closest index vocabulary tokens
(Graphify's constrained query expansion; vocab = FTS5 vocab + split identifier names, length 3-30).

### B. Worker layer (from Graphify's subagent logic, generalized to providers)

Adapter interface:
`run({ prompt, schema?, mode: "extract"|"code"|"review", cwd, model, effort, timeoutS }) -> { status, data|text, changed?, tokens, durationS, conversationId? }`
plus `capabilities { json, schema, edits, shell, continue, worktree }` and `detect()` (binary present, version).

- agy: existing flags (`-p`, `--output-format json`, `--json-schema`, `--mode plan|accept-edits`).
- claude: `claude -p --model <m> --output-format json` (schema via prompt + validation when no native schema flag);
  effort maps to model choice (haiku/sonnet/opus) and the effort setting.
- copilot, gemini, codex, opencode: same contract; schema emulated by prompt + JSON validation + one repair retry.

Catalog (`~/.kb/workers/catalog.json`, user-editable; seeded by `work-run --detect`):
per provider/model/effort: cost tier, quota source, strengths, limits (timeout, max input), capabilities.
Seed it from existing KB knowledge (agy hydrogen low/medium/high rules, never carbon, neon rarely; Claude haiku for chores).

Run log (`~/.kb/workers/runs.jsonl`): task kind (extract/summarize/code/test/review/docs), provider, model, effort, files,
ok/failed/timeout/quota, duration, tokens, number of fix-up rounds. `work-run --suggest <kind> [--size n]` ranks options
from catalog + recent outcomes (success rate, median time, fix-ups) and prints why; the orchestrator decides.
Quota-like failures (empty error in seconds) mark the provider cooling down for a while.

Fan-out engine (Graphify Step B, used by the docs pass, file summaries and `kb extract`):
- Chunking: at most ~22 files AND ~6000 lines per chunk; files over 2000 lines get their own chunk; same-directory files
  stay together.
- Dispatch: chunks run in parallel across the providers the caller chooses (one or several), bounded by per-provider
  concurrency from the catalog.
- Contract per chunk: fixed prompt from a versioned spec file; output JSON only, written to
  `~/.kb/tmp/<run>/chunk_NN.json`; must include `coverage: { path: lines_read }`.
- Validation: invalid/missing chunks are logged and retried once on the next provider in the chain; if more than half
  fail, the run stops and writes nothing.
- Coverage check: files with 0 coverage get their items dropped; short reads are kept but marked `partial` and queued for
  the next refresh.
- Cache: per file `sha1 + spec version`; a spec change invalidates; `partial` counts as a miss.
- Merge: replace-on-re-extract per source file; deterministic code facts always win over semantic ones on id collision.
- Code-only fast path: when only code files changed, no LLM call at all (code index refresh only).

### C. Semantic pass (docs + summaries)

- File summaries: today's `kb bootstrap/refresh`, moved onto the fan-out engine (cache, coverage, partial queue).
- Docs pass: README, docs/, plans, ADRs, SKILL.md, CLAUDE.md/AGENTS.md -> arch/decision/convention/gotcha entries with
  `paths` to the code they talk about, provenance `extracted` (stated in the doc) or `inferred`.
- `# WHY:` / `// NOTE:` / `// HACK:` comments are harvested deterministically (no LLM) as gotcha/decision candidates
  linked to `file:line`.
- Entry schema gains optional `source` (`agy-summary|docs-pass|human|orchestrator|comment`), `confidence`
  (`extracted|inferred|ambiguous`) and `verified` (ISO date). Serialization stays canonical; old lines are unchanged.

### D. Steering hook + always-on rules

- `hooks/kb-steer.ts` (PreToolUse on Read, Grep, and Bash grep/rg/cat/sed -n): when the target file is in the code index
  and has not been shown this session, inject `additionalContext` with its outline (budgeted) and KB note, and say
  "read only the line ranges you need". Never blocks. Cap 5 injections per session and agent; reset on SessionStart
  `compact`. Fails open within 2 s. Applies to subagents too.
- MCP server instructions and the orchestrate skill: "kb_outline/kb_def/kb_callers before reading; put this rule in
  every worker brief". The coder agent definition and agy briefs get the same rule; GEMINI.md section updated.

### E. Feedback loop

- `kb_feedback(id|query, outcome: useful|wrong|dead_end, note?)` appends to `.kb/feedback.jsonl` (repo) or global.
- `wrong` marks the entry `needs_check` (shown like STALE in kb_map); `dead_end` queries with no useful result are listed
  in kb_map under "known dead ends" so the next agent does not repeat them.

## Phases and briefs

Routing follows the orchestrate skill (agy drafts well-specified slices; Claude coder for iteration against tests).
Each phase ends green (`bun test`, `bun run typecheck`) and committed.

| # | Brief | Worker |
| --- | --- | --- |
| 0 | Spike: load web-tree-sitter + TS/Svelte/Go/Rust grammars in bun, parse one file each, report sizes and timing | claude coder (needs to run commands) |
| 1a | `code/parse.ts` + `code/extract.ts` for TS/JS with fixtures and tests | agy, then coder to fix tests |
| 1b | Svelte/Astro script extraction, Go, Rust extractors | agy (one brief per language) |
| 1c | `code/index.ts` tables, sha1 incremental refresh, shrink guard | agy |
| 1d | `code/budget.ts` + MCP tools/CLI `outline def callers callees importers imports section` | agy (server), agy (cli) |
| 1e | `kb_search` symbol hits + vocab suggestions on zero hits | agy |
| 2a | `workers/types.ts`, agy + claude adapters, fake-binary tests | agy, coder for tests |
| 2b | catalog + run log + `--suggest`; `bin/work-run.ts`; `agy-run` alias | agy |
| 2c | `fanout.ts` (chunking, chunk files, coverage, retry chain, cache, merge, guards) | coder (iteration-heavy) |
| 2d | copilot / gemini / codex / opencode adapters (fake-binary tests) | agy |
| 3a | move bootstrap/refresh/extract onto fan-out; provenance fields in store | agy + coder |
| 3b | docs pass + comment harvesting | agy |
| 4a | `hooks/kb-steer.ts` + install.sh wiring + tests | agy, coder for hook tests |
| 4b | orchestrate skill, coder agent, MCP instructions, GEMINI.md rules | agy |
| 5 | `kb_feedback` + kb_map sections | agy |
| 6 | benchmark: token cost of 10 real lookup tasks with and without v2 on agent-kit and one web repo | coder |

Balance: agy 13 / Claude 4 (0, 2c, 6, plus test iteration).

## Out of scope

Graph visualisation, clustering/communities, HTML/Obsidian/Neo4j exports, platform installers for other assistants,
video/audio transcription, Python and C/C++ extractors (later).

## Open risks

- web-tree-sitter grammar availability/versions in bun (phase 0 decides; regex fallback otherwise).
- Headless CLIs other than agy/claude: flags and JSON output unverified until installed.
- Hook context injection size: must stay within the budget to actually save tokens (measured in phase 6).
