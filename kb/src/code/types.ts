export type Lang = "typescript" | "tsx" | "javascript" | "go" | "rust" | "svelte" | "astro";
export type DefKind = "function" | "method" | "class" | "interface" | "type" | "enum" | "struct" | "trait" | "impl" | "const" | "module";
export interface CodeDef { name: string; kind: DefKind; parent: string | null; line: number; endLine: number; signature: string }
export interface CodeImport { source: string; line: number }
export interface CodeCall { callee: string; line: number; inDef: string | null }
export interface FileExtract { path: string; lang: Lang; defs: CodeDef[]; imports: CodeImport[]; calls: CodeCall[] }
