#!/bin/bash
# Idempotent installer: links agent-kit into Claude Code and Antigravity (agy).
set -euo pipefail
KIT="$(cd "$(dirname "$0")" && pwd)"
BUN="$(command -v bun)"
SERVER="$KIT/kb/src/server.ts"
SETTINGS="$HOME/.claude/settings.json"
GEMINI_MD="$HOME/.gemini/GEMINI.md"

echo "• deps"
(cd "$KIT/kb" && "$BUN" install --silent)

echo "• kb CLI → ~/.local/bin/kb"
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\nexec "%s" "%s/kb/src/cli.ts" "$@"\n' "$BUN" "$KIT" > "$HOME/.local/bin/kb"
chmod +x "$HOME/.local/bin/kb"

echo "• MCP server 'kb' → Claude Code (user scope)"
claude mcp remove kb -s user >/dev/null 2>&1 || true
claude mcp add --scope user kb -- "$BUN" "$SERVER" >/dev/null

echo "• MCP server 'kb' → agy"
agy mcp add kb "$BUN" "$SERVER" >/dev/null
# Headless agy auto-denies MCP calls unless allowed; syntax is mcp(<server>/<tool>).
AGY_SETTINGS="$HOME/.gemini/antigravity-cli/settings.json"
[ -f "$AGY_SETTINGS" ] || echo '{}' > "$AGY_SETTINGS"
# Reviews need read_file; agy rejects wildcards, so allow the code root (the kit's parent dir).
CODE_ROOT="$(dirname "$KIT")"
jq --arg rf "read_file($CODE_ROOT)" '.permissions //= {} | .permissions.allow = ((.permissions.allow // []) + ["mcp(kb/*)", $rf] | unique)' \
  "$AGY_SETTINGS" > "$AGY_SETTINGS.tmp" && mv "$AGY_SETTINGS.tmp" "$AGY_SETTINGS"

echo "• hooks → $SETTINGS"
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
add_hook PreToolUse "Edit|Write|MultiEdit|NotebookEdit|Bash" hooks/orchestrate-guard.ts

echo "• skills + agents → ~/.claude (symlinks)"
mkdir -p "$HOME/.claude/skills" "$HOME/.claude/agents"
for d in "$KIT"/skills/*/; do ln -sfn "${d%/}" "$HOME/.claude/skills/$(basename "$d")"; done
for f in "$KIT"/agents/*.md; do ln -sfn "$f" "$HOME/.claude/agents/$(basename "$f")"; done

echo "• agy-run → ~/.local/bin/agy-run"
printf '#!/bin/sh\nexec "%s" "%s/bin/agy-run.ts" "$@"\n' "$BUN" "$KIT" > "$HOME/.local/bin/agy-run"
chmod +x "$HOME/.local/bin/agy-run"

echo "• agy rules → $GEMINI_MD"
mkdir -p "$(dirname "$GEMINI_MD")"
touch "$GEMINI_MD"
if ! grep -q "agent-kit:kb" "$GEMINI_MD"; then
  cat >> "$GEMINI_MD" <<'EOF'
<!-- agent-kit:kb -->
## Knowledge base (kb MCP server)
Every repo has a shared AI knowledge base (.kb/, plus a global one). It exists to save tokens.
- Starting work in a repo: call kb_map once. Before reading or grepping files: kb_search (path= for a file/dir).
- STALE entries: verify against the file, then kb_put the correction.
- After learning anything non-obvious (fix, trap, decision, convention): kb_put it with author "agy". Terse bullets, link paths.
<!-- /agent-kit:kb -->
EOF
fi

echo "• global KB repo → ~/.kb/global"
"$BUN" "$KIT/kb/src/cli.ts" sync 2>&1 | sed 's/^/  /'

echo "done."
