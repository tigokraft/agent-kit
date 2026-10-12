import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { sandbox } from "./helpers.ts";

const server = join(import.meta.dir, "../src/server.ts");
const sb = sandbox();
let proc: ReturnType<typeof Bun.spawn>;
let buf = "";
const waiters = new Map<number, (v: any) => void>();
let nextId = 1;

async function pump() {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  }
}

function rpc(method: string, params: object = {}): Promise<any> {
  const id = nextId++;
  const p = new Promise((res) => waiters.set(id, res));
  (proc.stdin as any).write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return p;
}
const call = async (name: string, args: object) => (await rpc("tools/call", { name, arguments: args })).result.content[0].text as string;

beforeAll(async () => {
  proc = Bun.spawn(["bun", server], { cwd: sb.repo, env: { ...process.env, ...sb.env }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  pump();
  const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  expect(init.result.serverInfo.name).toBe("kb");
  expect(init.result.instructions).toContain("call kb_map once");
  (proc.stdin as any).write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
});
afterAll(() => proc.kill());

test("tools/list exposes the six kb tools", async () => {
  const res = await rpc("tools/list");
  expect(res.result.tools.map((t: any) => t.name).sort()).toEqual(["kb_delete", "kb_get", "kb_map", "kb_put", "kb_search", "kb_stale"]);
  const put = res.result.tools.find((t: any) => t.name === "kb_put");
  expect(put.inputSchema.required).toEqual(["type", "title", "body"]);
  expect(put.inputSchema.properties.type.enum).toContain("decision");
});

test("put defaults to the repo scope, get/search/map/stale/delete work end to end", async () => {
  expect(await call("kb_put", { type: "gotcha", title: "Heredoc trap", body: "- <tag> in briefs", tags: ["hook"], paths: ["missing.txt"], author: "t" })).toBe(
    "saved [repo] gotcha-heredoc-trap",
  );
  expect(await call("kb_put", { type: "lesson", title: "Global thing", body: "- applies everywhere", scope: "global" })).toBe("saved [global] lesson-global-thing");
  const search = await call("kb_search", { query: "heredoc" });
  expect(search).toMatch(/^\[repo\] gotcha-heredoc-trap · gotcha · Heredoc trap \[STALE: missing\.txt \(missing\)\]\n  /);
  expect(await call("kb_search", { query: "everywhere" })).toStartWith("[global] lesson-global-thing · lesson · Global thing");
  const get = await call("kb_get", { ids: ["gotcha-heredoc-trap", "lesson-global-thing", "zzz"] });
  expect(get).toContain("tags: hook | paths: missing.txt | updated: ");
  expect(get).toContain("\n\n---\n\n[global] lesson-global-thing");
  expect(get).toEndWith("not found: zzz");
  const map = await call("kb_map", {});
  expect(map).toStartWith("# repo repo: 1 entries, 1 stale\n\n## gotcha (1)\n- gotcha-heredoc-trap: Heredoc trap [STALE]");
  expect(map).toContain("# global: 1 entries");
  expect(await call("kb_stale", {})).toMatch(/^- gotcha-heredoc-trap · gotcha · Heredoc trap — missing\.txt \(missing\)$/);
  expect(await call("kb_delete", { ids: ["gotcha-heredoc-trap", "nope"] })).toBe("deleted [repo] gotcha-heredoc-trap\nnot found: nope");
  expect(await call("kb_stale", {})).toBe("No stale entries.");
});

test("limit applies per scope", async () => {
  for (const n of [1, 2, 3]) await call("kb_put", { type: "note", title: `Repo widget ${n}`, body: "- widget" });
  for (const n of [1, 2, 3]) await call("kb_put", { type: "note", title: `Global widget ${n}`, body: "- widget", scope: "global" });
  const out = await call("kb_search", { query: "widget", limit: 2 });
  expect(out.split("\n").filter((l) => l.startsWith("[repo]")).length).toBe(2);
  expect(out.split("\n").filter((l) => l.startsWith("[global]")).length).toBe(2);
});
