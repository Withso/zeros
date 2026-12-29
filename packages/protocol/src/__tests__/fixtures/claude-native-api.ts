import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

export const nativeQuestionInput = { questions: [{ question: "Which color?", header: "Color", multiSelect: false,
  options: [{ label: "Red", description: "First" }, { label: "Blue", description: "Second" }] }] };
type ApiRequestLog = readonly unknown[];
type Tool = { name: string; input: Record<string, unknown> | ((requests: ApiRequestLog) => Record<string, unknown>) };

/** Claude Code 2.1.352+ approves only a plan saved to the file its plan-mode
 * prompt names; it then adds `plan` and `planFilePath` to ExitPlanMode's
 * permission input. A plan sent in the tool input alone is refused. */
export function nativePlanSteps(plan: string): Tool[] {
  const planFile = (requests: ApiRequestLog) => {
    const path = JSON.stringify(requests[0] ?? {}).match(/\/[^"\\\s]*\/plans\/[a-z0-9-]+\.md/)?.[0];
    if (!path) throw new Error("Plan mode prompt named no plan file");
    return path;
  };
  return [
    { name: "Write", input: requests => ({ file_path: planFile(requests), content: plan }) },
    { name: "ExitPlanMode", input: {} },
  ];
}
type ToolResult = { type: "tool_result"; tool_use_id: string; content: unknown; is_error?: boolean };
type ApiRequest = { model: string; stream?: boolean; tools?: Array<{ name: string }>;
  messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }> };

/** Only the HTTP model reply is scripted; the pinned SDK and native tool loop run unchanged. A step with several tools
 * calls them in one reply. `aside` answers a request that isn't the chat's own, such as a helper's or the safety
 * check's, with text; such a request takes no step. */
export async function claudeNativeApi(steps: (directory: string) => Array<Tool | Tool[]>,
  aside?: (request: ApiRequest) => Promise<string> | string | undefined) {
  const directory = await mkdtemp(join(tmpdir(), "zeros-claude-native-api-"));
  const sdk = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
  const executable = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${process.platform === "win32" ? "claude.exe" : "claude"}`);
  const tools = steps(directory), requests: ApiRequest[] = [], results = new Map<string, ToolResult>();
  const children = new Map<ChildProcessWithoutNullStreams, Promise<void>>();
  let asides = 0, closing = false, closeTask: Promise<void> | undefined;
  function spawnClaudeCodeProcess(options: SpawnOptions) {
    if (closing) throw new Error("Native fixture is closing");
    const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, signal: options.signal, stdio: "pipe" });
    child.stderr.resume();
    child.once("error", () => {});
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    children.set(child, closed);
    void closed.then(() => children.delete(child));
    return child;
  }
  const server = createServer(async (request, response) => {
    if (!request.url?.startsWith("/v1/messages")) { response.writeHead(404); response.end("{}"); return; }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as ApiRequest;
    for (const message of body.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) if (block.type === "tool_result") results.set((block as ToolResult).tool_use_id, block as ToolResult);
    }
    const said = await aside?.(body), step = said === undefined ? tools[requests.length] : undefined;
    if (said === undefined) requests.push(body);
    const calls = step ? [step].flat().map((tool, index) => ({ type: "tool_use", id: `toolu_fixture_${requests.length}${index ? `_${index + 1}` : ""}`,
      name: tool.name, input: typeof tool.input === "function" ? tool.input(requests) : tool.input })) : [];
    const text = said ?? "Offline fixture complete.", blocks = calls.length ? calls : [{ type: "text", text }];
    const message = { id: said === undefined ? `msg_fixture_${requests.length}` : `msg_fixture_aside_${++asides}`, type: "message", role: "assistant", model: body.model, content: blocks,
      stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
    if (!body.stream) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(message)); return; }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of [
      { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } },
      ...blocks.flatMap((block, index) => [
        { type: "content_block_start", index, content_block: "input" in block ? { ...block, input: {} } : { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: "input" in block ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text } },
        { type: "content_block_stop", index },
      ]),
      { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ]) response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return { directory, executable, requests, results, spawnClaudeCodeProcess, running: () => children.size,
    env: { PATH: `${dirname(executable)}:${process.env.PATH}`, HOME: directory, ANTHROPIC_API_KEY: "offline-native-fixture-key",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, CLAUDE_CONFIG_DIR: join(directory, ".claude"),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" },
    close() {
      closing = true;
      return closeTask ??= (async () => {
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        // SDK close() returns before the native child's final filesystem writes.
        const grace = setTimeout(() => {
          for (const child of children.keys()) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 5_000);
        grace.unref();
        try { await Promise.all(children.values()); }
        finally { clearTimeout(grace); }
        await rm(directory, { recursive: true, force: true });
      })();
    },
  };
}
