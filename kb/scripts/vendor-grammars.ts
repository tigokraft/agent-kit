// Refresh the vendored tree-sitter grammars: bun scripts/vendor-grammars.ts
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PKG = "tree-sitter-wasm";
const VERSION = "2.0.4";
const LANGS = ["typescript", "tsx", "javascript", "go", "rust", "svelte", "astro"];
const OUT = join(import.meta.dir, "..", "grammars");

const tmp = mkdtempSync(join(tmpdir(), "vendor-grammars-"));
try {
  writeFileSync(join(tmp, "package.json"), "{}");
  const r = Bun.spawnSync(["bun", "add", "--exact", `${PKG}@${VERSION}`], { cwd: tmp, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error("bun add failed");
  mkdirSync(OUT, { recursive: true });
  for (const l of LANGS) copyFileSync(join(tmp, "node_modules", PKG, "out", l, `tree-sitter-${l}.wasm`), join(OUT, `tree-sitter-${l}.wasm`));
  writeFileSync(
    join(OUT, "README.md"),
    `# Vendored tree-sitter grammars

- Source package: \`${PKG}\` (npm), version \`${VERSION}\`
- Files: ${LANGS.map((l) => `\`tree-sitter-${l}.wasm\``).join(", ")}
- Licence: MIT
- Runtime: \`web-tree-sitter\` 0.27.2 (pinned exactly in \`kb/package.json\`); the grammar ABI must match it.

Refresh: \`cd kb && bun scripts/vendor-grammars.ts\` (installs the package into a temp dir and copies the files here).
Do not add the package as a dependency; only these wasm files are vendored.
`,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
