# Vendored tree-sitter grammars

- Source package: `tree-sitter-wasm` (npm), version `2.0.4`
- Files: `tree-sitter-typescript.wasm`, `tree-sitter-tsx.wasm`, `tree-sitter-javascript.wasm`, `tree-sitter-go.wasm`, `tree-sitter-rust.wasm`, `tree-sitter-svelte.wasm`, `tree-sitter-astro.wasm`
- Licence: MIT
- Runtime: `web-tree-sitter` 0.27.2 (pinned exactly in `kb/package.json`); the grammar ABI must match it.

Refresh: `cd kb && bun scripts/vendor-grammars.ts` (installs the package into a temp dir and copies the files here).
Do not add the package as a dependency; only these wasm files are vendored.
