import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AttemptInfo, type Spec, fanoutSchema, runFanout } from "../src/workers/fanout.ts";
import { tmp } from "./helpers.ts";

/** Fake agy: response text = real object + placeholder object; structured_output = placeholder. */
function fakeAgy(dir: string, mode: "placeholder" | "array"): string {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "agy.js");
  writeFileSync(
    script,
    `const a=process.argv.slice(2);
if(a[0]==="--version"){console.log("1");process.exit(0)}
const pIdx=a.indexOf("-p");
const prompt=pIdx>=0?a[pIdx+1]:a.join("\\n");
const files=[...prompt.matchAll(/^- (\\S+) \\((\\d+) lines\\)$/gm)].map(m=>[m[1],+m[2]]);
const items=files.map(([p])=>({sourceFile:p,name:"item-"+p}));
const ph={coverage:{README_md_placeholder:0},items:[]};
if(${JSON.stringify(mode)}==="placeholder"){
  const cov={};for(const [p,n] of files)cov[p]=n;
  const real={coverage:cov,items};
  console.log(JSON.stringify({conversation_id:"c",status:"SUCCESS",response:JSON.stringify(real)+"\\n"+JSON.stringify(ph),structured_output:ph,usage:{input_tokens:1,output_tokens:1}}));
}else{
  const cov=files.map(([p,n])=>({path:p,lines:n}));
  console.log(JSON.stringify({conversation_id:"c",status:"SUCCESS",response:"",structured_output:{coverage:cov,items},usage:{input_tokens:1,output_tokens:1}}));
}
`,
  );
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nexec bun "${script}" "$@"\n`, { mode: 0o755 });
  return bin;
}

const spec: Spec = {
  id: "t-fallback",
  version: "1",
  schema: fanoutSchema(),
  prompt: () => "do it",
};

let root: string;
beforeEach(() => {
  const base = tmp("fanout-fallback-");
  root = join(base, "root");
  mkdirSync(root, { recursive: true });
  process.env.KB_HOME = join(base, "home");
  writeFileSync(join(root, "a.ts"), "x\ny\n");
  writeFileSync(join(root, "b.ts"), "x\ny\n");
  (globalThis as any).__base = base;
});

describe("fanout text fallback", () => {
  test("placeholder structured data falls back to the real object in text", async () => {
    process.env.AGY_BIN = fakeAgy(join((globalThis as any).__base, "agy"), "placeholder");
    const attempts: AttemptInfo[] = [];
    const r = await runFanout({ spec, files: ["a.ts", "b.ts"], root, chain: ["agy"], onAttempt: (a) => attempts.push(a) });
    expect(attempts.map((a) => a.status)).toEqual(["ok"]);
    expect(r.aborted).toBeUndefined();
    expect(r.perFile.map((p) => p.status)).toEqual(["ok", "ok"]);
    expect(r.items.map((i) => i.sourceFile).sort()).toEqual(["a.ts", "b.ts"]);
  });

  test("array-shaped coverage is accepted and the schema asks for it", async () => {
    process.env.AGY_BIN = fakeAgy(join((globalThis as any).__base, "agy"), "array");
    const s = spec.schema as any;
    expect(s.properties.coverage.type).toBe("array");
    const r = await runFanout({ spec, files: ["a.ts", "b.ts"], root, chain: ["agy"] });
    expect(r.perFile.map((p) => p.status)).toEqual(["ok", "ok"]);
    expect(r.items).toHaveLength(2);
  });
});
