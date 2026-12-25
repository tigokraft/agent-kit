# agent-kit

Agent tooling that works with any coding-agent CLI you have (Claude Code, Antigravity `agy`, GitHub Copilot, Gemini CLI, Codex, OpenCode), including just one of them. Built on bun + TypeScript.

![Token savings: 93.9% fewer lookup tokens than a grep-and-read agent, 10 of 10 answers correct](docs/assets/token-savings.svg)

| Part | What it is |
| --- | --- |
| `kb/` | Shared AI knowledge base: MCP server (`kb`), `kb` CLI, SessionEnd extraction hook. Saves tokens: agents search the KB before reading files. |
| `bin/work-run.ts` | Runs a brief through any worker provider and prints a compact report (`work-run`). `agy-run` is the older agy-only runner. |
| `bin/piece-gate.ts` | Check that one piece of a split task (or, with `--suite`, a whole branch) is done: clean tree, scope, signatures kept, enough tests passed on HEAD; a changed test file is sent to review; each run leaves a record in the git dir (`piece-gate --help`). |
| `bin/claude-usage` | Token use of Claude Code sessions and workers from the local session logs, as tables or per worker as `--json` (needs `python3`; `claude-usage --help`). |
| `bin/job-score.ts` | Per finished job, the tokens and cost of all its workers next to tests kept and changed, rounds and lines; lists workers in no job (`job-score --help`; prices in `bin/job-score-prices.json`). |
| `hooks/kb-steer.ts` | Claude Code hook that injects a file's outline (from the code index) before it is read whole. Soft: never blocks. |
| `hooks/orchestrate-guard.ts` | Claude Code hook that keeps the main session from editing files while orchestrator mode is on. |
| `skills/orchestrate`, `skills/orchestrate-off` | The orchestrator workflow and its user-only off switch. |
| `agents/coder.md` | Claude Code only: Sonnet subagent, an optional extra delivery path next to `work-run`. |
| `agents/critic.md` | Claude Code only: read-only Opus design critic the orchestrator consults before briefing code on a technical decision. |
| `agents/planner.md` | Claude Code only: Sonnet subagent that plans, then after the critic writes the skeleton and one brief per piece. |
| `agents/verifier.md` | Claude Code only: Sonnet subagent without edit tools that checks a fixed commit and hands over evidence. |
| `agents/typist.md` | Claude Code only: slim Haiku subagent that writes one fully described file; no search or KB tools. |
| `install.sh` | Idempotent installer that wires the above into whichever of the six CLIs are installed. |

## Install

Needs `bun`, `jq` and at least one of `claude`, `agy`, `copilot`, `gemini`, `codex`, `opencode` on PATH. With Claude Code it also needs an existing `~/.claude/settings.json` (backed up to `settings.json.bak-agent-kit`).

```sh
./install.sh
```

For every detected CLI the installer registers the `kb` MCP server (agy also gets the permission rules `mcp(kb/*)` and `read_file(<parent of this checkout>)`) and appends the KB usage rules to that CLI's global instructions file (`~/.gemini/GEMINI.md`, `~/.copilot/copilot-instructions.md`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`). It also installs the `kb`, `work-run`, `agy-run`, `piece-gate` and `job-score` launchers and a `claude-usage` link in `~/.local/bin` and creates/syncs the global KB in `~/.kb/global`. Claude Code additionally gets the four hooks merged into `~/.claude/settings.json` and the skills and the agents in `agents/` symlinked into `~/.claude`; the other CLIs get the `orchestrate` skill in `~/.agents/skills`. Restart the CLIs afterwards. `work-run --detect` shows what was found.

Support matrix (see [docs/providers.md](docs/providers.md) for details):

| Provider | Code edits | Shell in code mode | Status |
| --- | --- | --- | --- |
| `claude` | yes | yes (allowlist) | primary adapter |
| `agy` | yes (`accept-edits`) | no | primary adapter |
| `copilot` | yes | yes (allowlist) | implemented; confirm with `work-run --probe copilot` |
| `gemini` | yes (`auto_edit`) | no | implemented; confirm with `work-run --probe gemini` |
| `codex`, `opencode` | no (review/extract only) | no | flags unverified (tested with fake binaries) |

The orchestrator guard hook only exists in Claude Code. Other CLIs follow the `orchestrate` skill text without a hard stop.

## Knowledge base

Each repo keeps `.kb/kb.jsonl` (committed here; a public repo should git-ignore `.kb/` instead, as this one does); one global KB lives in `~/.kb/global` (a git repo, push it to a private remote to share it). One JSON object per line, sorted by id, keys in this order, empty `tags`/`paths`/`hashes` omitted:

```json
{"id":"gotcha-x","type":"gotcha","title":"...","tags":["a"],"paths":["src/x.ts"],"hashes":{"src/x.ts":"63afd6b7dd"},"author":"coder","updated":"2026-10-12T10:39:03.795Z","body":"- terse bullets"}
```

`hashes` holds the first 10 hex chars of the sha1 of each linked file at write time. An entry is **stale** when a linked file is gone (`missing`) or its current hash differs (`changed`). Directories are never "changed". `.kb/.gitignore` ignores `index.db*` and `.lock`; `.kb/.gitattributes` sets `kb.jsonl merge=union`. The SQLite FTS5 index (`.kb/index.db`, porter stemming) is disposable and rebuilt whenever `kb.jsonl` changes.

The repo KB is the one of the git repo containing the working directory (or the `repo` argument), so a nested repo such as `server/` has its own `.kb`. Entry types: `map file arch decision convention lesson gotcha note todo`. Default id: `<type>-<slug(title)>` (60 chars) or `file-<slug(path)>` for a single-path file entry.

**Code index:** deterministic tree-sitter index (TS/JS/TSX, Svelte, Astro, Go, Rust) stored in `.kb/index.db` next to the FTS index, refreshed incrementally by file mtime/size/sha1 on every lookup, never committed, no LLM. Grammars are vendored in `kb/grammars` (refresh with `bun kb/scripts/vendor-grammars.ts`); generated dirs and `.d.ts`/`.min.js` are skipped; calls resolved by name carry a confidence (inferred 0.95/0.85/0.55, ambiguous 0.2).

**Feedback:** `.kb/feedback.jsonl` (repo) / `~/.kb/global/feedback.jsonl` is an append-only log, committed with `merge=union`, one JSON object per line: `{"ts","outcome","id"?,"query"?,"note"?,"author"}`. `kb.jsonl` is never rewritten by feedback. An entry is NEEDS CHECK when its latest feedback is `wrong` and it was not updated since; the mark shows in `kb_map`, `kb_search` and `kb_stale`. Dead ends are keyed by the lower-cased query; a later `useful` for the same query clears one.

### MCP tools (server `kb`)

| Tool | Does |
| --- | --- |
| `kb_map` | Repo overview + `id: title` index grouped by type, STALE marks. `scope`, `repo`. |
| `kb_search` | Full-text search (keywords, any order) + `type`, `tags` (all must match), `path` (file or directory), `limit` (default 10, per scope), `scope`. Returns ids + snippets, adds a symbols section, and suggests real index words on zero hits. |
| `kb_get` | Full entries by `ids`. |
| `kb_put` | Create/update (`type`, `title`, `body` required; same `id` = update; default scope repo, global outside a repo). Computes `hashes` from `paths`. |
| `kb_delete` | Delete entries by `ids`. |
| `kb_feedback` | `outcome` `useful`/`wrong`/`dead_end` + `id` and/or `query` + `note`. `wrong` flags the entry NEEDS CHECK (until it is updated or marked useful), `dead_end` lists the query under "known dead ends" in `kb_map`. |
| `kb_stale` | Repo entries whose linked files changed or disappeared. |
| `kb_outline` | File defs + KB note as `file:line` text within `budget` (200..20000, default 2000). |
| `kb_def` | Symbol definitions as `file:line` ranges, signatures, and file KB notes within `budget` (default 2000). |
| `kb_callers` | Callers of a symbol as `file:line` sites with enclosing def, confidence, and text-only mentions (`depth` 1..3, `budget` default 2000). |
| `kb_callees` | Symbols called inside a function or method as `file:line` sites with confidence within `budget` (default 2000). |
| `kb_importers` | Files importing a repo-relative path as `file:line` edges within `budget` (default 2000). |
| `kb_imports` | Imports of a repo-relative file as `file:line` edges within `budget` (default 2000). |
| `kb_section` | Markdown sections matching a heading as `file:line` text within `budget` (default 2000). |

Check the server: `bun kb/scripts/list-tools.ts`.

### CLI (`kb`)

```
kb bootstrap [--force] [--model m] [--concurrency n] [--repo path]   summarize repo files via a worker provider into .kb/
kb refresh                                                          same, only new/stale files
kb map                                                              rebuild the repo overview entry
kb extract <transcript.jsonl> [--force]                             pull lessons/decisions from a Claude session via a worker provider
echo <body> | kb put --type t --title t [--tags a,b] [--paths x,y] [--scope global]
kb search <query> | kb get <id...> | kb stale | kb reindex
kb feedback <useful|wrong|dead_end> [id] [--query q] [--note n]    mark an entry wrong or a query a dead end
kb outline <path> [--budget n] [--repo path]                        file defs + KB note (file:line)
kb def <name> [--budget n] [--repo path]                            symbol definitions + file KB notes
kb callers <name> [--depth n] [--budget n] [--repo path]            callers + text-only mentions cross-check
kb callees <name> [--budget n] [--repo path]                        callees inside a function/method
kb importers <path> [--budget n] [--repo path]                      files importing path
kb imports <path> [--budget n] [--repo path]                        imports of path
kb section <heading> [--budget n] [--repo path]                     markdown section matching heading
kb code-stats [--repo path]                                         refresh code index and print stats
kb sync                                                             commit + pull + push ~/.kb/global
```

**Steering hook** (`hooks/kb-steer.ts`, Claude Code only): on `Read`, `Grep` of a file, and simple `Bash` readers (`cat`, `head`, `tail`, `grep`, `rg`, `sed -n`, no pipes), when the target is a source file of 3 KB or more that is in an existing code index and was not shown yet, it injects the outline (about 1200 tokens) and the file's KB note as `additionalContext` and says to read only the line ranges needed. Ranged reads, small files, non-indexed files and repos without `.kb/index.db` are left alone (the hook never builds an index). Cap: 5 injections per session and agent (subagents count separately), reset on `SessionStart` `compact`; it fails open after 2 s. State: `~/.kb/state/steer/<session_id>.json`.

The SessionEnd hook runs `kb extract <transcript>` detached; progress goes to `~/.kb/logs/extract.log`, processed transcripts to `~/.kb/state/extracted.json`.

## agy-run

```sh
agy-run [--model m] [--dir path] [--worktree name] [--continue <conversation_id>] [--timeout s] < brief
agy-run --review [--base ref] [--no-diff] < what-to-review
```

Code mode runs agy with `--mode accept-edits` (edits only, it cannot run commands); `--worktree name` works in `<repo>/.worktrees/name` on branch `agy/name`. Review mode is read-only (`--mode plan`) and appends `git diff HEAD` (or `git diff <base>`) unless `--no-diff`. Output:

```
STATUS: ok · code · gemini-4-hydrogen-medium · 65s · agy tokens in 149341 out 35697
CONVERSATION: <id>  (follow-up: agy-run --continue <id> [--worktree name])
WORKTREE: .worktrees/name (branch agy/name)
CHANGED (2):
 README.md | 54 +++...
 docker-compose.yml (new, 46 lines)

SUMMARY: ... / FILES: ... / QUESTIONS: ... / NOTES: ...
```

Exit codes: 0 ok, 1 agy failed (hand the brief to `coder`), 2 usage error. Defaults: model `gemini-4-hydrogen-medium` (`AGY_RUN_MODEL`), timeout 900 s.

## Orchestrator mode

`/orchestrate` (skill) makes the main session ask, hand out planning, coding and checking (`work-run` workers, or the `planner`, `coder`, `critic`, `verifier` and `typist` subagents in Claude Code) and record knowledge, without writing code or running tests itself. It names no provider: it runs `work-run --detect`, then `work-run --suggest KIND` per slice, so it works the same with one provider (claude only, copilot only, ...) or several. Briefs are contracts (goal, inputs, do-not-load, task, outputs, check, commits, out of scope), and `work-run --step NAME` keeps each brief and report on disk under `.orchestrate/NAME/` (git-ignored) so any session or provider can resume (`work-run --steps`, `echo pass | work-run --check NAME`).

In Claude Code a guard hook enforces it: loading the `orchestrate` skill or typing `/orchestrate` switches it on (state file `~/.kb/state/orchestrate/<session_id>`), the user's `/orchestrate-off` switches it off, and while on, `PreToolUse` denies `Edit`/`Write`/`MultiEdit`/`NotebookEdit` and shell writes to project files (redirects, `rm`, `mv`, `cp`, `tee`, `sed -i`, `git apply`, inline `python -c`/`node -e` writers, ...) in the main session only. Shell writes whose targets are all under `/tmp`, `/private/tmp`, `$TMPDIR` or the session scratchpad are allowed (a command that also touches a project file is still denied); the `Write` tool stays denied everywhere. Subagent calls carry `agent_id` and are never touched. Heredoc bodies (briefs) are data, so `<`, `>` and `->` inside them are fine. Other CLIs have no such hook: the skill text is the only enforcement.

Commits during orchestrated work are granular, one line, Conventional Commits. `work-run` workers cannot commit or push (the allowlist blocks it), so the orchestrator commits their worktree output before it is verified; main moves only to a commit that was checked.

## Tests

```sh
cd kb && bun install && bun test
bun run typecheck   # tsc --noEmit over kb/, bin/ and hooks/
```

Covers the store (byte-identical round trip on copies of the real `kb.jsonl` files when present under `~/dev/TarnFS` and `~/.kb/global`), FTS search, put/get/delete, stale detection, the code index (parsing, incremental refresh, outline/def/callers/callees/importers/imports/section, confidence), the MCP server over stdio, the CLI, bootstrap/extract/sync with a fake `agy`, the guard (main vs subagent, on/off, shell write detection), and `agy-run` (arguments, report format, failures) with a fake `agy`.

Environment: `KB_HOME` (default `~/.kb`), `KB_GLOBAL_DIR`, `KB_AGY_MODEL` (default `gemini-4-hydrogen-medium`), `AGY_BIN`, `AGY_RUN_MODEL`.

## Workers (work-run)

One CLI (`bin/work-run.ts`) over `agy`, `claude`, `copilot`, `gemini`, `codex`, and `opencode`. Reads the brief from stdin and prints a compact report (`STATUS`, `CONVERSATION`, `WORKTREE`, `CHANGED`, `FALLBACK`, response).

```sh
work-run --provider claude --worktree feat-x --test "bun test" < brief
work-run --mode review [--base ref] [--no-diff] < what-to-review
work-run --mode extract --provider agy < prompt
```

Flags: `--provider p` (default: see below), `--model m`, `--effort low|medium|high|xhigh`, `--kind k` (default: mode), `--dir path`, `--continue id`, `--timeout s` (default 900), `--fallback p1,p2`, `--force`.

Info commands:

```sh
work-run --detect                    # available CLIs, catalog entries, and health
work-run --suggest KIND [--mode m]   # ranked catalog entries for a task kind
work-run --runs [n]                  # last n run log entries (default 20)
work-run --probe [provider]          # live {"ok": true} check; updates run log
```

Orchestration helpers: `--step NAME` saves `.orchestrate/NAME/brief.md` and `report.md`; `work-run --steps` lists steps with their exit state and check verdict; `echo "pass" | work-run --check NAME` (or `fail: why`) writes `check.md`. `code` mode worktrees are `.worktrees/NAME` on branch `work/NAME`.

Exit codes: `0` ok, `1` failed, `2` usage error, `3` cooling down, blocked, or unavailable. With `--fallback p1,p2`, `quota`, `unavailable`, and `auth` failures automatically try the next provider.

**Which provider by default:** `--provider` > `default` in `$KB_HOME/workers/config.json` (repo override `.kb/workers-config.json`) > the first installed CLI. The same file takes `enabled` (allowed providers) and `fallback` (tried on `quota`/`unavailable`/`auth` when `--fallback` is not given), e.g. `{"enabled": ["claude"], "default": "claude"}` for a Claude-only setup. `kb bootstrap/refresh/extract/docs/map` use the same resolution (`--providers a,b` overrides). `work-run --detect` prints the result.

**Catalog and override:** seeded into `$KB_HOME/workers/catalog.json` on first load. A repo can override or add entries in `.kb/workers.json` (matched by `id`; `{"id": "...", "disabled": true}` disables an entry).

**Run log, cool-down, and blocking:** every run and `--probe` appends a record to `$KB_HOME/workers/runs.jsonl`. A `quota` status puts that provider in a 30-minute cool-down; `auth` or `unavailable` as the latest run marks it `blocked`. Cooling/blocked providers are skipped (exit `3`) until the cool-down expires, a later successful run or `--probe [provider]` clears it, or `--force` overrides it.

### Safety

- **Worktree required for `code` mode:** `--worktree NAME` isolates edits in `<repo>/.worktrees/NAME` on branch `agy/NAME`.
- **Command allowlist from `--test`:** accepts only known test/check runners (`bun test`, `npm/pnpm/yarn test`, `bun/npm/pnpm run <script>`, `cargo test/check/clippy`, `go test/vet`, `pytest`, `python -m pytest`, `tsc`) plus read-only git (`git status`, `git diff`, `git log`, `git show`). Rejects shell metacharacters, quotes, newlines, env assignments, and `sh`/`bash`/`zsh`/`env`/`node` launchers.
- **Shared deny list:** `git push/remote/config/reset/clean/checkout/branch/worktree`, `git --output`, `curl`, `wget`, `nc`, `ssh`, `scp`, `rsync`, `ftp`, `gh`, `sudo`, `chmod`, `dd`, package installs, `npx`/`bunx`, and `rm` are denied on shell-capable CLIs.
- **Scrubbed environment:** workers receive only `PATH`, `HOME`, `USER`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `GH_HOST`, and provider-prefixed vars (`ANTHROPIC_`, `CLAUDE_`, `COPILOT_`, `GEMINI_`, `OPENAI_`, `OPENCODE_`, `CODEX_`, `AGY_`, `KB_`, `XDG_`), stripping `GH_TOKEN`, `AWS_*`, `SSH_AUTH_SOCK`, and `COPILOT_ALLOW_ALL`.
- **`code` mode restrictions:** `codex` and `opencode` are barred from `code` mode (`unavailable`) because they cannot enforce the per-command allowlist; `agy` is edits-only (`--mode accept-edits`, no shell); `gemini` uses `--approval-mode auto_edit` (never `--yolo`).
- **Read-only modes (`review`, `extract`):** `agy` (`--mode plan`), `claude` (`--permission-mode plan` + `--disallowed-tools Edit Write MultiEdit NotebookEdit Bash WebFetch WebSearch`), `copilot` (`--deny-tool shell --deny-tool write --deny-tool url`), `gemini` (`--approval-mode plan`), `codex` (unverified: `--sandbox read-only --ask-for-approval never`), `opencode` (unverified: `OPENCODE_CONFIG_CONTENT` denying `edit`, `bash`, `webfetch`).

### Limits

- `bun test`, `bun run`, and other test runners execute repo code that the worker can write.
- CLIs may merge user-level configuration.
- Prefix allow/deny rules cannot constrain every argument.

## Benchmark

`bun kb/scripts/bench.ts` measures the token cost of 10 lookup tasks (definitions, callers, importers, file overviews, concept search) on agent-kit and a 400-file web repo, with and without the KB.

| Compared with | Per task (mean) | Token-weighted |
| --- | --- | --- |
| Agent that reads whole files | 97.0% fewer | 98.3% fewer |
| Agent that greps and reads line ranges | 59.1% fewer | 93.9% fewer |

Where grep is already cheap (few importers, structure of a small file) there is little to save, so the per-task mean is lower than the token-weighted figure. The numbers cover tool output and file reads only; model output and reasoning are not counted, so this is not a cut in total session usage. Method, per-task results and limits: [docs/benchmark.md](docs/benchmark.md). Regenerate the chart above with `bun kb/scripts/bench-svg.ts`.

## Roadmap

KB v2 (code index, multi-provider workers, steering hook): see [docs/plan-kb-v2.md](docs/plan-kb-v2.md).
