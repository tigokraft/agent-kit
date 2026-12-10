import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { extractFile } from "../src/code/extract.ts";
import { langOf } from "../src/code/parse.ts";

const def = (x: any, name: string) => x.defs.find((d: any) => d.name === name);

describe("langOf", () => {
  test("maps extensions", () => {
    expect(langOf("a/b.ts")).toBe("typescript");
    expect(langOf("a.mts")).toBe("typescript");
    expect(langOf("a.tsx")).toBe("tsx");
    expect(langOf("a.jsx")).toBe("javascript");
    expect(langOf("a.cjs")).toBe("javascript");
    expect(langOf("a.go")).toBe("go");
    expect(langOf("a.rs")).toBe("rust");
    expect(langOf("a.svelte")).toBe("svelte");
    expect(langOf("a.astro")).toBe("astro");
    expect(langOf("a.md")).toBeNull();
    expect(langOf("Makefile")).toBeNull();
  });
  test("unsupported file extracts to null", async () => {
    expect(await extractFile("a.md", "# hi")).toBeNull();
  });
});

describe("typescript", () => {
  const src = `import { a } from "./a";
const lazy = import("./lazy");
export interface Foo { x: number }
export type Id = string;
export enum Color { Red }
export class Box {
  put(v: number) {
    helper(v);
    this.items.push(v);
  }
}
export const run = () => {
  new Box();
  return helper(1);
};
function helper(n: number) { return n; }
helper(0);
`;
  test("defs, imports, calls", async () => {
    const x = (await extractFile("x.ts", src))!;
    expect(x.lang).toBe("typescript");
    expect(def(x, "Foo")).toMatchObject({ kind: "interface", parent: null, line: 3, endLine: 3, signature: "export interface Foo { x: number }" });
    expect(def(x, "Id").kind).toBe("type");
    expect(def(x, "Color").kind).toBe("enum");
    expect(def(x, "Box")).toMatchObject({ kind: "class", line: 6, endLine: 11 });
    expect(def(x, "put")).toMatchObject({ kind: "method", parent: "Box", line: 7, endLine: 10 });
    expect(def(x, "run")).toMatchObject({ kind: "function", line: 12, endLine: 15, signature: "export const run = () => {" });
    expect(def(x, "helper")).toMatchObject({ kind: "function", line: 16 });
    expect(x.imports).toEqual([{ source: "./a", line: 1 }, { source: "./lazy", line: 2 }]);
    expect(x.calls).toContainEqual({ callee: "helper", line: 8, inDef: "put" });
    expect(x.calls).toContainEqual({ callee: "push", line: 9, inDef: "put" });
    expect(x.calls).toContainEqual({ callee: "Box", line: 13, inDef: "run" });
    expect(x.calls).toContainEqual({ callee: "helper", line: 17, inDef: null });
  });

  test("multi-declarator const uses declarator range/signature and shared-line calls resolve via byte offsets", async () => {
    const multi = [
      "export const a = () => { foo(); },",
      "  b = () => {",
      "    return bar();",
      "  };",
      "function p() { one(); } function q() { two(); } three();",
    ].join("\n");
    const x = (await extractFile("multi.ts", multi))!;
    expect(def(x, "a")).toMatchObject({ kind: "function", line: 1, endLine: 1, signature: "a = () => { foo(); }" });
    expect(def(x, "b")).toMatchObject({ kind: "function", line: 2, endLine: 4, signature: "b = () => {" });
    expect(x.calls).toContainEqual({ callee: "foo", line: 1, inDef: "a" });
    expect(x.calls).toContainEqual({ callee: "bar", line: 3, inDef: "b" });
    expect(x.calls).toContainEqual({ callee: "one", line: 5, inDef: "p" });
    expect(x.calls).toContainEqual({ callee: "two", line: 5, inDef: "q" });
    expect(x.calls).toContainEqual({ callee: "three", line: 5, inDef: null });

    const oneLine = (await extractFile("same.ts", "const x = () => f(), y = () => g();"))!;
    expect(def(oneLine, "x")).toMatchObject({ line: 1, endLine: 1, signature: "x = () => f()" });
    expect(def(oneLine, "y")).toMatchObject({ line: 1, endLine: 1, signature: "y = () => g()" });
    expect(oneLine.calls).toEqual([
      { callee: "f", line: 1, inDef: "x" },
      { callee: "g", line: 1, inDef: "y" },
    ]);
  });
});

describe("javascript and tsx", () => {
  test("javascript has no TS node types but extracts", async () => {
    const x = (await extractFile("a.js", `import b from "b";\nclass A { m() { f(); } }\nfunction f() {}\n`))!;
    expect(x.defs.map((d) => [d.name, d.kind, d.parent])).toEqual([["A", "class", null], ["m", "method", "A"], ["f", "function", null]]);
    expect(x.imports).toEqual([{ source: "b", line: 1 }]);
    expect(x.calls).toEqual([{ callee: "f", line: 2, inDef: "m" }]);
  });
  test("tsx counts uppercase JSX elements as calls", async () => {
    const src = `import { Counter } from "./Counter";\nexport function App() {\n  return <div><Counter start={1} /><Box>hi</Box></div>;\n}\n`;
    const x = (await extractFile("App.tsx", src))!;
    expect(def(x, "App")).toMatchObject({ kind: "function", line: 2, endLine: 4 });
    expect(x.calls.map((c) => c.callee).sort()).toEqual(["Box", "Counter"]);
    expect(x.calls.every((c) => c.inDef === "App")).toBe(true);
  });
  test("jsx uses the javascript grammar", async () => {
    const x = (await extractFile("a.jsx", `function A() { return <Foo />; }\n`))!;
    expect(x.calls).toEqual([{ callee: "Foo", line: 1, inDef: "A" }]);
  });
});

describe("go", () => {
  test("receiver becomes parent", async () => {
    const src = `package p

import (
	"fmt"
	str "strings"
)

type S struct{ n int }
type I interface{ M() }
type A = string

func (s *S) Get() int {
	fmt.Println("x")
	return s.n
}

func New() *S { return &S{} }
`;
    const x = (await extractFile("a.go", src))!;
    expect(def(x, "S")).toMatchObject({ kind: "struct", line: 8 });
    expect(def(x, "I").kind).toBe("interface");
    expect(def(x, "Get")).toMatchObject({ kind: "method", parent: "S", line: 12, endLine: 15, signature: "func (s *S) Get() int {" });
    expect(def(x, "New")).toMatchObject({ kind: "function", parent: null });
    expect(x.imports).toEqual([{ source: "fmt", line: 4 }, { source: "strings", line: 5 }]);
    expect(x.calls).toContainEqual({ callee: "Println", line: 13, inDef: "Get" });
  });
});

describe("rust", () => {
  test("impl and trait methods", async () => {
    const src = `use std::fmt;
struct P { x: i32 }
trait T { fn t(&self); }
impl fmt::Display for P {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { write!(f, "x") }
}
impl P {
    fn new() -> P { helper() }
}
fn helper() -> P { P { x: 1 } }
`;
    const x = (await extractFile("a.rs", src))!;
    expect(def(x, "P")).toMatchObject({ kind: "struct", line: 2 });
    expect(def(x, "T").kind).toBe("trait");
    expect(def(x, "t")).toMatchObject({ kind: "method", parent: "T" });
    expect(x.defs.filter((d) => d.kind === "impl").map((d) => [d.name, d.line, d.endLine])).toEqual([["P", 4, 6], ["P", 7, 9]]);
    expect(def(x, "fmt")).toMatchObject({ kind: "method", parent: "P", line: 5 });
    expect(def(x, "new")).toMatchObject({ kind: "method", parent: "P" });
    expect(def(x, "helper")).toMatchObject({ kind: "function", parent: null, line: 10 });
    expect(x.imports).toEqual([{ source: "std::fmt", line: 1 }]);
    expect(x.calls).toContainEqual({ callee: "helper", line: 8, inDef: "new" });
    expect(x.calls).toContainEqual({ callee: "write", line: 5, inDef: "fmt" });
  });
});

describe("svelte and astro", () => {
  test("svelte script block keeps file line numbers", async () => {
    const src = `<h1>hi</h1>\n<script lang="ts">\n  import { x } from "./x";\n  function go() { x(); }\n  let n = $state(0);\n</script>\n`;
    const x = (await extractFile("A.svelte", src))!;
    expect(x.lang).toBe("svelte");
    expect(def(x, "go")).toMatchObject({ kind: "function", line: 4, endLine: 4 });
    expect(x.imports).toEqual([{ source: "./x", line: 3 }]);
    expect(x.calls).toContainEqual({ callee: "x", line: 4, inDef: "go" });
    expect(x.calls).toContainEqual({ callee: "$state", line: 5, inDef: null });
  });
  test("svelte module + instance scripts", async () => {
    const src = `<script module>\n  export function a() {}\n</script>\n<script>\n  function b() {}\n</script>\n`;
    const x = (await extractFile("B.svelte", src))!;
    expect(x.defs.map((d) => [d.name, d.line])).toEqual([["a", 2], ["b", 5]]);
  });
  test("astro frontmatter", async () => {
    const src = `---\nimport Card from "../Card.astro";\nfunction pick() { return load(); }\n---\n<Card />\n`;
    const x = (await extractFile("P.astro", src))!;
    expect(x.lang).toBe("astro");
    expect(def(x, "pick")).toMatchObject({ kind: "function", line: 3 });
    expect(x.imports).toEqual([{ source: "../Card.astro", line: 2 }]);
    expect(x.calls).toContainEqual({ callee: "load", line: 3, inDef: "pick" });
  });
});

describe("real file", () => {
  test("kb/src/store.ts", async () => {
    const path = join(import.meta.dir, "..", "src", "store.ts");
    const x = (await extractFile(path, await Bun.file(path).text()))!;
    expect(def(x, "Entry")).toMatchObject({ kind: "interface", parent: null });
    expect(def(x, "KbStore").kind).toBe("class");
    expect(x.defs.find((d) => d.name === "put" && d.parent === "KbStore")?.kind).toBe("method");
    expect(x.imports.length).toBeGreaterThan(0);
  });
});

describe("typescript call shapes", () => {
  const src = `async function f() {
  const a = await agyJson<{ files: string[] }>(p, s);
  const b = await o.fetchIt<T>(x);
  const c = gen<T>(1);
  o.method<T>(x);
  const d = new Foo<T>(x);
  const e = new Bar(y);
  fn?.(x);
  o?.m(1);
}
`;
  test("generic, await-generic, new and optional calls", async () => {
    const x = (await extractFile("c.ts", src))!;
    const has = (callee: string, line: number) => expect(x.calls).toContainEqual({ callee, line, inDef: "f" });
    has("agyJson", 2);
    has("fetchIt", 3);
    has("gen", 4);
    has("method", 5);
    has("Foo", 6);
    has("Bar", 7);
    has("fn", 8);
    has("m", 9);
  });
});
