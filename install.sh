#!/bin/bash
# Idempotent installer: wires agent-kit into whichever agent CLIs are installed
# (claude, agy, copilot, gemini, codex, opencode). One CLI is enough.
set -euo pipefail
KIT="$(cd "$(dirname "$0")" && pwd)"
BUN="$(command -v bun || true)"
SERVER="$KIT/kb/src/server.ts"
SETTINGS="$HOME/.claude/settings.json"

[ -n "$BUN" ] || { echo "bun is required (https://bun.sh)"; exit 1; }
command -v jq >/dev/null || { echo "jq is required"; exit 1; }

CLIS=()
for c in claude agy copilot gemini codex opencode; do
  command -v "$c" >/dev/null 2>&1 && CLIS+=("$c")
done
[ "${#CLIS[@]}" -gt 0 ] || { echo "no agent CLI found on PATH (looked for: claude agy copilot gemini codex opencode)"; exit 1; }
has() { local c; for c in "${CLIS[@]}"; do [ "$c" = "$1" ] && return 0; done; return 1; }
echo "• detected: ${CLIS[*]}"

# warn <what>: a per-CLI step that failed must not stop the others.
warn() { echo "  ! $1 (continuing)"; }

echo "• deps"
(cd "$KIT/kb" && "$BUN" install --silent)

echo "• kb + work-run + piece-gate + job-score + claude-usage launchers → ~/.local/bin"
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\nexec "%s" "%s/kb/src/cli.ts" "$@"\n' "$BUN" "$KIT" > "$HOME/.local/bin/kb"
printf '#!/bin/sh\nexec "%s" "%s/bin/work-run.ts" "$@"\n' "$BUN" "$KIT" > "$HOME/.local/bin/work-run"
printf '#!/bin/sh\nexec "%s" "%s/bin/piece-gate.ts" "$@"\n' "$BUN" "$KIT" > "$HOME/.local/bin/piece-gate"
printf '#!/bin/sh\nexec "%s" "%s/bin/job-score.ts" "$@"\n' "$BUN" "$KIT" > "$HOME/.local/bin/job-score"
ln -sfn "$KIT/bin/claude-usage" "$HOME/.local/bin/claude-usage"
# agy-run stays as the old name for the agy-only runner.
printf '#!/bin/sh\nexec "%s" "%s/bin/agy-run.ts" "$@"\n' "$BUN" "$KIT" > "$HOME/.local/bin/agy-run"
chmod +x "$HOME/.local/bin/kb" "$HOME/.local/bin/work-run" "$HOME/.local/bin/agy-run" "$HOME/.local/bin/piece-gate" "$HOME/.local/bin/job-score"

echo "• MCP server 'kb'"
if has claude; then
  echo "  claude"
  claude mcp remove kb -s user >/dev/null 2>&1 || true
  claude mcp add --scope user kb -- "$BUN" "$SERVER" >/dev/null || warn "claude mcp add failed"
fi
if has agy; then
  echo "  agy"
  agy mcp add kb "$BUN" "$SERVER" >/dev/null || warn "agy mcp add failed"
  # Headless agy auto-denies MCP calls unless allowed; syntax is mcp(<server>/<tool>).
  AGY_SETTINGS="$HOME/.gemini/antigravity-cli/settings.json"
  mkdir -p "$(dirname "$AGY_SETTINGS")"
  [ -f "$AGY_SETTINGS" ] || echo '{}' > "$AGY_SETTINGS"
  # Reviews need read_file; agy rejects wildcards, so allow the code root (the kit's parent dir).
  CODE_ROOT="$(dirname "$KIT")"
  jq --arg rf "read_file($CODE_ROOT)" '.permissions //= {} | .permissions.allow = ((.permissions.allow // []) + ["mcp(kb/*)", $rf] | unique)' \
    "$AGY_SETTINGS" > "$AGY_SETTINGS.tmp" && mv "$AGY_SETTINGS.tmp" "$AGY_SETTINGS"
fi
if has gemini; then
  echo "  gemini"
  gemini mcp remove kb -s user >/dev/null 2>&1 || true
  gemini mcp add -s user kb "$BUN" "$SERVER" >/dev/null 2>&1 || warn "gemini mcp add failed"
fi
if has copilot; then
  echo "  copilot"
  copilot mcp remove kb >/dev/null 2>&1 || true
  copilot mcp add kb -- "$BUN" "$SERVER" >/dev/null 2>&1 || warn "copilot mcp add failed"
fi
if has codex; then
  echo "  codex (unverified: written without the CLI installed)"
  codex mcp remove kb >/dev/null 2>&1 || true
  codex mcp add kb -- "$BUN" "$SERVER" >/dev/null 2>&1 || warn "codex mcp add failed"
fi
if has opencode; then
  echo "  opencode"
  opencode mcp add --global kb -- "$BUN" "$SERVER" >/dev/null 2>&1 || warn "opencode mcp add failed (already registered?)"
fi

if has claude; then
  [ -f "$SETTINGS" ] || { echo "~/.claude/settings.json is missing: start Claude Code once, then re-run"; exit 1; }
  echo "• Claude Code hooks → $SETTINGS (the orchestrator guard is Claude Code only)"
  cp "$SETTINGS" "$SETTINGS.bak-agent-kit"
  # add_hook <event> <matcher|""> <script>: replaces any previous entry for the same script.
  add_hook() {
    local cmd="\"$BUN\" \"$KIT/$3\""
    jq --arg ev "$1" --arg m "$2" --arg cmd "$cmd" --arg key "$(basename "$3")" '
      .hooks //= {} | .hooks[$ev] //= [] |
      .hooks[$ev] |= map(select((.hooks // []) | map(.command) | any(contains($key)) | not)) |
      .hooks[$ev] += [ (if $m == "" then {} else {matcher: $m} end) + {hooks: [{type: "command", command: $cmd}]} ]
    ' "$SETTINGS" > "$SETTINGS.tmp" && mv "$SETTINGS.tmp" "$SETTINGS"
  }
  add_hook SessionEnd "" kb/src/hook-session-end.ts
  add_hook UserPromptSubmit "" hooks/orchestrate-guard.ts
  add_hook PostToolUse "Skill" hooks/orchestrate-guard.ts
  # PreToolUse needs its own entry; add_hook dedupes by script name per event, so this is safe to re-run.
  add_hook PreToolUse "Edit|Write|MultiEdit|NotebookEdit|Bash|Agent|SendMessage" hooks/orchestrate-guard.ts
  # Soft steering: outline of an indexed file before it is read whole. Never blocks; "compact" clears what was shown.
  add_hook PreToolUse "Read|Grep|Bash" hooks/kb-steer.ts
  add_hook SessionStart "compact" hooks/kb-steer.ts

  echo "• skills + agents → ~/.claude (symlinks)"
  mkdir -p "$HOME/.claude/skills" "$HOME/.claude/agents"
  for d in "$KIT"/skills/*/; do ln -sfn "${d%/}" "$HOME/.claude/skills/$(basename "$d")"; done
  for f in "$KIT"/agents/*.md; do ln -sfn "$f" "$HOME/.claude/agents/$(basename "$f")"; done
fi

# Agent Skills location shared by Codex and Gemini CLI; the user-only off switch needs the Claude hook, so it stays out.
if has gemini || has codex || has copilot || has opencode; then
  echo "• orchestrate skill → ~/.agents/skills (no guard hook there: the skill text is the only enforcement)"
  mkdir -p "$HOME/.agents/skills"
  ln -sfn "$KIT/skills/orchestrate" "$HOME/.agents/skills/orchestrate"
fi

# kb_rules <file> <author>: write the KB usage rules between markers; an older block is replaced, text around it is kept.
kb_rules() {
  mkdir -p "$(dirname "$1")"
  touch "$1"
  if grep -q "agent-kit:kb" "$1"; then
    awk '/<!-- agent-kit:kb -->/{skip=1} !skip{print} /<!-- \/agent-kit:kb -->/{skip=0}' "$1" > "$1.tmp" && mv "$1.tmp" "$1"
  fi
  cat >> "$1" <<RULES
<!-- agent-kit:kb -->
## Knowledge base (kb MCP server)
Every repo has a shared AI knowledge base (.kb/, plus a global one). It exists to save tokens.
- Starting work in a repo: call kb_map once. Before reading or grepping files: kb_search (path= for a file/dir).
- Before reading a source file: call kb_outline (or kb_def / kb_callers for a symbol), then read only the line ranges needed. When you write a brief for another agent, copy this rule into it.
- STALE or NEEDS CHECK entries: verify against the file, then kb_put the correction. A wrong entry or a search that went nowhere: kb_feedback (wrong + id, dead_end + query).
- After learning anything non-obvious (fix, trap, decision, convention): kb_put it with author "$2". Terse bullets, link paths.
<!-- /agent-kit:kb -->
RULES
}
echo "• KB rules in each CLI's global instructions"
if has agy;      then kb_rules "$HOME/.gemini/GEMINI.md" agy; fi
if has gemini && ! has agy; then kb_rules "$HOME/.gemini/GEMINI.md" gemini; fi
if has copilot;  then kb_rules "$HOME/.copilot/copilot-instructions.md" copilot; fi
if has codex;    then kb_rules "$HOME/.codex/AGENTS.md" codex; fi
if has opencode; then kb_rules "$HOME/.config/opencode/AGENTS.md" opencode; fi

echo "• global KB repo → ~/.kb/global"
"$BUN" "$KIT/kb/src/cli.ts" sync 2>&1 | sed 's/^/  /'

echo "• providers (work-run --detect)"
"$BUN" "$KIT/bin/work-run.ts" --detect 2>&1 | sed 's/^/  /' || true

echo "done."
