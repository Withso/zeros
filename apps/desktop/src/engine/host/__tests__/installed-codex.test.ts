import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { codexCommandTurn } from "../installed-codex";

it.runIf(process.env.ZEROS_TEST_CODEX_CLI === "1")("runs the packaged Codex through the one approved tool with no native shell, files or images", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "codex-kit-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const kit = join(dir, "kit");
  execFileSync(process.execPath, ["scripts/build-internal-host.mjs", kit], {
    env: { PATH: process.env.PATH, HOME: dir, ZEROS_INTERNAL_CODEX: "1" }, stdio: "pipe",
  });
  const offered: string[][] = [];
  const results: boolean[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/responses" || req.method !== "POST" || req.headers.authorization !== "Bearer offline") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { tools, input } = JSON.parse(Buffer.concat(chunks).toString());
    const first = offered.length === 0;
    offered.push(tools.map((tool: { name: string }) => tool.name).sort());
    if (!first) results.push(JSON.stringify(input).includes("isolated-result"));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const response = { id: "r_" + offered.length };
    const item = first
      ? { type: "function_call", name: "workspace_command", call_id: "call1", arguments: JSON.stringify({ command: "pwd" }) }
      : { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "done" }] };
    for (const event of [{ type: "response.created", response }, { type: "response.output_item.done", item },
      { type: "response.completed", response }]) {
      res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  const runCommand = vi.fn(async () => ({ exitCode: 0, output: "isolated-result" }));
  const generate = codexCommandTurn(join(kit, "codex"), { loopbackPort: address.port });
  const output = [];
  for await (const part of generate({ prompt: "Test", signal: AbortSignal.timeout(15_000), runCommand })) output.push(part);
  expect(runCommand).toHaveBeenCalledExactlyOnceWith("pwd");
  expect(results).toEqual([true]);
  expect(output.join("")).toEqual("done");
  const allowed = ["request_user_input", "workspace_command"];
  expect(offered).toEqual([allowed, allowed]);
}, 30_000);
