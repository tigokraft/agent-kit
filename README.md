# agent-kit

Agent tooling for Claude Code and Antigravity (`agy`), built on bun + TypeScript.

| Part | What it is |
| --- | --- |
| `kb/` | Shared AI knowledge base: MCP server (`kb`), `kb` CLI, SessionEnd extraction hook. Saves tokens: agents search the KB before reading files. |
| `bin/agy-run.ts` | Runs a brief through headless agy and prints a compact report (`agy-run`). |
| `hooks/orchestrate-guard.ts` | Claude Code hook that keeps the main session from editing files while orchestrator mode is on. |
| `skills/orchestrate`, `skills/orchestrate-off` | The orchestrator workflow and its user-only off switch. |
| `agents/coder.md` | Sonnet worker the orchestrator delegates single briefs to. |
| `install.sh` | Idempotent installer that links all of the above into Claude Code and agy. |

## Install

Needs `bun`, `jq`, `claude` and `agy` on PATH, and an existing `~/.claude/settings.json` (the installer backs it up to `settings.json.bak-agent-kit`).

```sh
./install.sh
```

It installs the kb dependencies, writes the `kb` and `agy-run` launchers to `~/.local/bin`, registers the `kb` MCP server with Claude Code and agy (plus the agy permission rules `mcp(kb/*)` and `read_file(<parent of this checkout>)`), merges the four hooks into `~/.claude/settings.json`, symlinks the skills and the `coder` agent into `~/.claude`, adds a KB section to `~/.gemini/GEMINI.md`, and creates/syncs the global KB in `~/.kb/global`. Restart Claude Code afterwards.

## Knowledge base

Each repo keeps `.kb/kb.jsonl` (committed); one global KB lives in `~/.kb/global` (a git repo, push it to a private remote to share it). One JSON object per line, sorted by id, keys in this order, empty `tags`/`paths`/`hashes` omitted:

```json
{"id":"gotcha-x","type":"gotcha","title":"...","tags":["a"],"paths":["src/x.ts"],"hashes":{"src/x.ts":"63afd6b7dd"},"author":"coder","updated":"2026-10-12T10:39:03.795Z","body":"- terse bullets"}
```

`hashes` holds the first 10 hex chars of the sha1 of each linked file at write time. An entry is **stale** when a linked file is gone (`missing`) or its current hash differs (`changed`). Directories are never "changed". `.kb/.gitignore` ignores `index.db*` and `.lock`; `.kb/.gitattributes` sets `kb.jsonl merge=union`. The SQLite FTS5 index (`.kb/index.db`, porter stemming) is disposable and rebuilt whenever `kb.jsonl` changes.

The repo KB is the one of the git repo containing the working directory (or the `repo` argument), so a nested repo such as `server/` has its own `.kb`. Entry types: `map file arch decision convention lesson gotcha note todo`. Default id: `<type>-<slug(title)>` (60 chars) or `file-<slug(path)>` for a single-path file entry.

**Code index:** deterministic tree-sitter index (TS/JS/TSX, Svelte, Astro, Go, Rust) stored in `.kb/index.db` next to the FTS index, refreshed incrementally by file mtime/size/sha1 on every lookup, never committed, no LLM. Grammars are vendored in `kb/grammars` (refresh with `bun kb/scripts/vendor-grammars.ts`); generated dirs and `.d.ts`/`.min.js` are skipped; calls resolved by name carry a confidence (inferred 0.95/0.85/0.55, ambiguous 0.2).

### MCP tools (server `kb`)

| Tool | Does |
| --- | --- |
| `kb_map` | Repo overview + `id: title` index grouped by type, STALE marks. `scope`, `repo`. |
| `kb_search` | Full-text search (keywords, any order) + `type`, `tags` (all must match), `path` (file or directory), `limit` (default 10, per scope), `scope`. Returns ids + snippets, adds a symbols section, and suggests real index words on zero hits. |
| `kb_get` | Full entries by `ids`. |
| `kb_put` | Create/update (`type`, `title`, `body` required; same `id` = update; default scope repo, global outside a repo). Computes `hashes` from `paths`. |
| `kb_delete` | Delete entries by `ids`. |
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
kb bootstrap [--force] [--model m] [--concurrency n] [--repo path]   summarize repo files via agy into .kb/
kb refresh                                                          same, only new/stale files
kb map                                                              rebuild the repo overview entry
kb extract <transcript.jsonl> [--force]                             pull lessons/decisions from a Claude session via agy
echo <body> | kb put --type t --title t [--tags a,b] [--paths x,y] [--scope global]
kb search <query> | kb get <id...> | kb stale | kb reindex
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

`/orchestrate` (skill) makes the main session plan, ask, delegate (`agy-run` or `coder` subagents), verify and record knowledge instead of coding. The guard hook enforces it: loading the `orchestrate` skill or typing `/orchestrate` switches it on (state file `~/.kb/state/orchestrate/<session_id>`), the user's `/orchestrate-off` switches it off, and while on, `PreToolUse` denies `Edit`/`Write`/`MultiEdit`/`NotebookEdit` and shell writes to project files (redirects, `rm`, `mv`, `cp`, `tee`, `sed -i`, `git apply`, inline `python -c`/`node -e` writers, ...) in the main session only. Shell writes whose targets are all under `/tmp`, `/private/tmp`, `$TMPDIR` or the session scratchpad are allowed (a command that also touches a project file is still denied); the `Write` tool stays denied everywhere. Subagent calls carry `agent_id` and are never touched. Heredoc bodies (agy briefs) are data, so `<`, `>` and `->` inside them are fine.

Commits during orchestrated work are granular, one line, Conventional Commits; workers push to `wip/<step>`, main is pushed only after the orchestrator verified the step.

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

Flags: `--provider p` (default `agy`), `--model m`, `--effort low|medium|high|xhigh`, `--kind k` (default: mode), `--dir path`, `--continue id`, `--timeout s` (default 900), `--fallback p1,p2`, `--force`.

Info commands:

```sh
work-run --detect                    # available CLIs, catalog entries, and health
work-run --suggest KIND [--mode m]   # ranked catalog entries for a task kind
work-run --runs [n]                  # last n run log entries (default 20)
work-run --probe [provider]          # live {"ok": true} check; updates run log
```

Exit codes: `0` ok, `1` failed, `2` usage error, `3` cooling down, blocked, or unavailable. With `--fallback p1,p2`, `quota`, `unavailable`, and `auth` failures automatically try the next provider.

**Catalog and override:** seeded into `$KB_HOME/workers/catalog.json` on first load. A repo can override or add entries in `.kb/workers.json` (matched by `id`; `{"id": "...", "disabled": true}` disables an entry).

**Run log, cool-down, and blocking:** every run and `--probe` appends a record to `$KB_HOME/workers/runs.jsonl`. A `quota` status puts that provider in a 30-minute cool-down; `auth` or `unavailable` as the latest run marks it `blocked`. Cooling/blocked providers are skipped (exit `3`) until the cool-down expires, a successful `--probe [provider]` clears the block, or `--force` overrides it.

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

## Roadmap

KB v2 (code index, multi-provider workers, steering hook): see [docs/plan-kb-v2.md](docs/plan-kb-v2.md).
