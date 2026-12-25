# Providers

agent-kit has no preferred vendor. Each CLI is an adapter in `kb/src/workers/providers/`; `work-run`, `kb bootstrap/refresh/extract/docs/map` and the `orchestrate` skill pick providers by capability, health and cost, never by name.

## Choosing the provider set

1. `--provider` (work-run) or `--providers a,b` (kb) wins.
2. `$KB_HOME/workers/config.json` (repo override `.kb/workers-config.json`):

   ```json
   { "enabled": ["claude"], "default": "claude", "fallback": [] }
   ```

   `enabled` limits what may run, `default` is the primary, `fallback` is tried on `quota`/`unavailable`/`auth`.
3. Otherwise the first installed CLI in this order: agy, claude, copilot, gemini, codex, opencode.

`work-run --detect` shows installed CLIs, health, capabilities and the resulting default. `work-run --suggest KIND` ranks catalog entries and prints the flags to pass. A catalog seeded before a provider existed gets that provider's entries added on load (providers the file already mentions, including disabled ones, are never touched).

## Single-provider setups

Nothing special is needed: the chain has one entry. Differences to expect:

- No cheaper model to hand slices to, so the gain is context isolation and a fresh, read-only reviewer (run reviews with `--mode review`, never in the conversation that wrote the code).
- No `--fallback`: quota or auth failures stop the run (exit 1 or 3); wait out the 30-minute cool-down or `--probe`.
- Edit-only providers (agy, gemini) cannot run the `--test` command: a worker or the verifier runs the tests; the orchestrator reads the record. A shell-capable one (claude, copilot) runs the allowlisted test command inside the worktree.
- Providers without `resume` (codex, opencode) cannot `--continue`; send a fresh, smaller brief instead.

## Capabilities

| Provider | edits | shell | resume | native schema | Notes |
| --- | --- | --- | --- | --- | --- |
| claude | yes | allowlist | yes | yes | haiku/sonnet/opus catalog entries; read-only modes deny all write and web tools |
| agy | yes (`--mode accept-edits`) | no | yes | yes | models `gemini-4-hydrogen-*` (low/medium/high/xhigh); an empty "agy ERROR" within seconds means quota; long runs need `--timeout 2400`, then `--continue` and tell it to save edits in a given order |
| copilot | yes | allowlist | yes | emulated | read-only modes use `--deny-tool shell/write/url` |
| gemini | yes (`auto_edit`) | no | yes | emulated | never `--yolo`; read-only mode `--approval-mode plan` |
| codex | no | no | no | emulated | review/extract only; flags unverified |
| opencode | no | no | no | emulated | review/extract only; flags unverified (`OPENCODE_CONFIG_CONTENT` deny list) |

Quirks live in the catalog (`strengths` / `avoid` per entry in `$KB_HOME/workers/catalog.json`), not in briefs. Verify an adapter on your machine with `work-run --probe PROVIDER`.

## Adding a provider

Implement `Provider` (`kb/src/workers/types.ts`): `name`, `capabilities`, `bin()` (honour a `<NAME>_BIN` override for tests), `detect()` and `run()`; register it in `providers/index.ts`; add a seed entry in `catalog.ts`; add a fake-binary test next to `workers-adapters-*.test.ts`. The installer needs one line for its MCP registration.
