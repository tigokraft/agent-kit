import type { Node, Range, Tree } from "web-tree-sitter";
import { getParser, getQuery, langOf } from "./parse.ts";
import type { CodeCall, CodeDef, CodeImport, DefKind, FileExtract, Lang } from "./types.ts";

// Shared JS/TS core. The JS grammar lacks the TS-only node types, so those live in TS_ONLY.
const CORE_Q = `
(function_declaration name: (identifier) @name) @def.function
(generator_function_declaration name: (identifier) @name) @def.function
(class_declaration name: (_) @name) @def.class
(method_definition name: (_) @name) @def.method
(variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)]) @def.function
(import_statement source: (string (string_fragment) @imp))
(export_statement source: (string (string_fragment) @imp))
(call_expression function: (import) arguments: (arguments (string (string_fragment) @imp)))
(call_expression function: (identifier) @call)
(call_expression function: (member_expression property: (property_identifier) @call))
(call_expression function: (await_expression (identifier) @call))
(call_expression function: (await_expression (member_expression property: (property_identifier) @call)))
(new_expression constructor: (identifier) @call)
`;
const TS_ONLY_Q = `
(abstract_class_declaration name: (_) @name) @def.class
(interface_declaration name: (_) @name) @def.interface
(type_alias_declaration name: (_) @name) @def.type
(enum_declaration name: (_) @name) @def.enum
`;
const JSX_Q = `
(jsx_opening_element name: (identifier) @jsx)
(jsx_self_closing_element name: (identifier) @jsx)
`;
const GO_Q = `
(function_declaration name: (identifier) @name) @def.function
(method_declaration name: (field_identifier) @name) @def.method
(type_spec name: (type_identifier) @name type: (struct_type)) @def.struct
(type_spec name: (type_identifier) @name type: (interface_type)) @def.interface
(type_spec name: (type_identifier) @name type: [(type_identifier) (qualified_type) (pointer_type) (slice_type) (map_type) (function_type)]) @def.type
(import_spec path: (interpreted_string_literal) @imp)
(call_expression function: (identifier) @call)
(call_expression function: (selector_expression field: (field_identifier) @call))
`;
const RS_Q = `
(function_item name: (identifier) @name) @def.function
(function_signature_item name: (identifier) @name) @def.function
(struct_item name: (type_identifier) @name) @def.struct
(enum_item name: (type_identifier) @name) @def.enum
(trait_item name: (type_identifier) @name) @def.trait
(impl_item type: (_) @name) @def.impl
(mod_item name: (identifier) @name) @def.module
(type_item name: (type_identifier) @name) @def.type
(const_item name: (identifier) @name) @def.const
(use_declaration argument: (_) @imp)
(call_expression function: (identifier) @call)
(call_expression function: (scoped_identifier name: (identifier) @call))
(call_expression function: (field_expression field: (field_identifier) @call))
(macro_invocation macro: (identifier) @call)
`;

type Core = "typescript" | "tsx" | "javascript" | "go" | "rust";
const QUERY: Record<Core, string> = {
  typescript: CORE_Q + TS_ONLY_Q,
  tsx: CORE_Q + TS_ONLY_Q + JSX_Q,
  javascript: CORE_Q + JSX_Q,
  go: GO_Q,
  rust: RS_Q,
};

interface RawDef { name: string; kind: DefKind; parent: string | null; start: number; end: number; si: number; ei: number; signature: string }
interface Acc { defs: RawDef[]; imports: CodeImport[]; calls: { callee: string; line: number; si: number }[] }

const containsRange = (a: { si: number; ei: number }, b: { si: number; ei: number }) => a.si <= b.si && a.ei >= b.ei;
const NOT_CALL_SCOPE = new Set<DefKind>(["class", "impl", "module", "interface", "trait"]);

async function run(src: string, lang: Core, ranges: Range[] | undefined, acc: Acc, lines: string[]): Promise<boolean> {
  const parser = await getParser(lang);
  const tree: Tree | null = parser.parse(src, null, ranges ? { includedRanges: ranges } : undefined);
  if (!tree) return false;
  try {
    const hasError = tree.rootNode.hasError;
    const q = await getQuery(lang, QUERY[lang]);
    const blockDefs: RawDef[] = [];
    for (const m of q.matches(tree.rootNode)) {
      const cap = (n: string) => m.captures.find((c) => c.name === n)?.node;
      const defCap = m.captures.find((c) => c.name.startsWith("def."));
      if (defCap) {
        const n = defCap.node;
        const nameNode = cap("name");
        if (!nameNode) continue;
        // widen to the wrapping export_statement / lexical_declaration so the range and signature include `export`/`const`
        // unless this variable_declarator shares a declaration with other declarators
        let outer: Node = n;
        let useOwnFirstLine = false;
        if (n.type === "variable_declarator") {
          const decl = n.parent;
          const isOnly =
            decl?.type === "lexical_declaration" &&
            decl.namedChildren.filter((c) => c.type === "variable_declarator").length === 1;
          if (isOnly) {
            outer = decl;
            if (outer.parent?.type === "export_statement") outer = outer.parent;
          } else {
            useOwnFirstLine = true;
          }
        } else if (outer.parent?.type === "export_statement") {
          outer = outer.parent;
        }
        let name = nameNode.text.replace(/\s+/g, " ");
        if (lang === "rust" && defCap.name === "def.impl") name = name.replace(/<.*$/s, "").replace(/^&\s*(mut\s+)?/, "").trim();
        let parent: string | null = null;
        if (lang === "go" && n.type === "method_declaration") {
          const recv = n.childForFieldName("receiver")?.text.match(/\*?\s*([A-Za-z_]\w*)\s*(?:\[.*\])?\s*\)$/s);
          if (recv) parent = recv[1]!;
        }
        const firstLine = useOwnFirstLine
          ? (n.text.split(/\r?\n/, 1)[0] ?? "")
          : (lines[outer.startPosition.row] ?? "");
        blockDefs.push({
          name,
          kind: defCap.name.slice(4) as DefKind,
          parent,
          start: outer.startPosition.row + 1,
          end: outer.endPosition.row + 1,
          si: outer.startIndex,
          ei: outer.endIndex,
          signature: firstLine.trim().slice(0, 160),
        });
        continue;
      }
      const imp = cap("imp");
      if (imp) {
        const source = lang === "go" ? imp.text.replace(/^["`]|["`]$/g, "") : imp.text;
        acc.imports.push({ source, line: imp.startPosition.row + 1 });
        continue;
      }
      const call = cap("call");
      if (call) { acc.calls.push({ callee: call.text, line: call.startPosition.row + 1, si: call.startIndex }); continue; }
      const jsx = cap("jsx");
      if (jsx && /^[A-Z]/.test(jsx.text)) acc.calls.push({ callee: jsx.text, line: jsx.startPosition.row + 1, si: jsx.startIndex });
    }
    // nest: parent = innermost enclosing def of this block (unless set, e.g. Go receiver)
    blockDefs.sort((a, b) => a.si - b.si || b.ei - a.ei);
    for (const d of blockDefs) {
      let best: RawDef | undefined;
      for (const o of blockDefs) if (o !== d && o.si <= d.si && o.ei >= d.ei && (o.si !== d.si || o.ei !== d.ei) && (!best || (best.si <= o.si && best.ei >= o.ei))) best = o;
      if (!d.parent && best) d.parent = best.name;
      // Rust: fn inside impl/trait is a method
      if (lang === "rust" && d.kind === "function" && best && (best.kind === "impl" || best.kind === "trait")) d.kind = "method";
    }
    acc.defs.push(...blockDefs);
    return hasError;
  } finally {
    tree.delete();
  }
}

/** Script block ranges: Svelte `<script>` raw_text, Astro frontmatter (+ body `<script>`). */
async function scriptRanges(src: string, lang: "svelte" | "astro"): Promise<Range[]> {
  const tree = (await getParser(lang)).parse(src);
  if (!tree) return [];
  const ranges: Range[] = [];
  try {
    const walk = (n: Node) => {
      const isBlock = n.type === "frontmatter_js_block" || (n.type === "raw_text" && n.parent?.type === "script_element");
      if (isBlock) ranges.push({ startIndex: n.startIndex, endIndex: n.endIndex, startPosition: n.startPosition, endPosition: n.endPosition });
      else for (const c of n.children) walk(c);
    };
    walk(tree.rootNode);
  } finally {
    tree.delete();
  }
  return ranges;
}

export async function extractFile(path: string, src: string): Promise<FileExtract | null> {
  const lang: Lang | null = langOf(path);
  if (!lang) return null;
  const lines = src.split("\n");
  const acc: Acc = { defs: [], imports: [], calls: [] };
  if (lang === "svelte" || lang === "astro") {
    // one parse per block so a `<script module>` + `<script>` pair does not merge into one program
    for (const r of await scriptRanges(src, lang)) await run(src, "typescript", [r], acc, lines);
  } else {
    const hadError = await run(src, lang, undefined, acc, lines);
    if (hadError && lang === "javascript" && path.toLowerCase().endsWith(".jsx")) {
      const alt: Acc = { defs: [], imports: [], calls: [] };
      const altError = await run(src, "tsx", undefined, alt, lines);
      if (!altError) { acc.defs = alt.defs; acc.imports = alt.imports; acc.calls = alt.calls; }
    }
  }
  acc.defs.sort((a, b) => a.start - b.start || b.end - a.end || a.si - b.si || b.ei - a.ei);
  const defs: CodeDef[] = acc.defs.map((d) => ({ name: d.name, kind: d.kind, parent: d.parent, line: d.start, endLine: d.end, signature: d.signature }));
  const calls: CodeCall[] = acc.calls.map((c) => {
    let best: RawDef | undefined;
    for (const o of acc.defs) {
      if (NOT_CALL_SCOPE.has(o.kind)) continue;
      if (o.si <= c.si && c.si < o.ei && (!best || containsRange(best, o))) best = o;
    }
    return { callee: c.callee, line: c.line, inDef: best?.name ?? null };
  });
  return { path, lang, defs, imports: acc.imports, calls };
}
