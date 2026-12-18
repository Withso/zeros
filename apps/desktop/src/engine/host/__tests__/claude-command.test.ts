import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { devClaudeText } from "../dev-claude";

const tool = "mcp__workspace__run";

it.skipIf(process.env.ZEROS_TEST_CLAUDE_SDK !== "1").each(["source", "installed"])("the %s Claude SDK exposes just the scoped workspace tool to a synthetic loopback model", async mode => {
  const bwrap = process.platform === "linux" ? process.env.ZEROS_TEST_BWRAP : undefined;
  const root = mkdtempSync(join(realpathSync(tmpdir()), "zt-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".git"), "gitdir: private");
  const script = "echo tool-verified > reply && cat reply";
  const offered: string[][] = [];
  const results: boolean[] = [];
  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith("/v1/messages") || req.method !== "POST") { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: {name: string}[]; messages: unknown[] };
    const first = !offered.length;
    offered.push(request.tools?.map(t => t.name) ?? []);
    if (!first) results.push(JSON.stringify(request.messages).includes("tool-verified"));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, fields: object = {}) =>
      res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
    event("message_start", { message: { id: "msg_" + offered.length, type: "message", role: "assistant",
      model: "claude-haiku-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    event("content_block_start", { index: 0, content_block: first ?
      { type: "tool_use", id: "toolu_1", name: tool, input: {} } : { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: first
      ? { type: "input_json_delta", partial_json: JSON.stringify({ command: script }) }
      : { type: "text_delta", text: "verified" } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
    event("message_stop");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  let runClaude = devClaudeText;
  let executable: string | undefined;
  if (mode === "installed") {
    const kit = join(root, "kit");
    execFileSync(process.execPath, ["scripts/build-internal-host.mjs", kit], {
      env: { PATH: process.env.PATH, HOME: root, ZEROS_INTERNAL_CLAUDE: "1" }, stdio: "pipe",
    });
    runClaude = createRequire(import.meta.url)(join(kit, "claude.cjs")).devClaudeText;
    executable = join(kit, "claude");
  }
  const generate = runClaude({ loopbackPort: address.port }, executable);
  const signal = AbortSignal.timeout(30_000);
  const run = bwrap && (await import("../linux-workspace-shell")).linuxWorkspaceCommand(bwrap);
  const runCommand = vi.fn(async (command: string) =>
    run ? run(root, command, signal, () => true) : { exitCode: 0, output: "tool-verified" });
  const text = [];
  for await (const part of generate({ prompt: "Test the command tool.", signal, runCommand })) text.push(part);
  expect(offered).toEqual([[tool], [tool]]);
  expect(results).toEqual([true]);
  expect(runCommand).toHaveBeenCalledExactlyOnceWith(script);
  if (run) expect(readFileSync(join(root, "reply"), "utf8")).toBe("tool-verified\n");
  expect(text.join("")).toEqual("verified");
}, 45_000);
