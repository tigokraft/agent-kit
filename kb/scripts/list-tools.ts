#!/usr/bin/env bun
// Starts the kb MCP server over stdio, performs initialize + tools/list and prints the tool names.
// Usage: bun kb/scripts/list-tools.ts   (exit 1 unless all six tools are listed)
const server = new URL("../src/server.ts", import.meta.url).pathname;
const proc = Bun.spawn(["bun", server], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const send = (m: object) => (proc.stdin as any).write(JSON.stringify(m) + "\n");
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "list-tools", version: "0" } } });
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
const dec = new TextDecoder();
let buf = "";
let names: string[] = [];
while (!names.length) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += dec.decode(value);
  for (const line of buf.split("\n")) {
    try {
      const msg = JSON.parse(line);
      if (msg.id === 2) names = msg.result.tools.map((t: { name: string }) => t.name);
    } catch {}
  }
}
proc.kill();
console.log(names.join("\n"));
process.exit(names.length === 6 ? 0 : 1);
