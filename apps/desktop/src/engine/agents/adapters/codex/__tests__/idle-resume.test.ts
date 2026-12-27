import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LocalRuntimeClocks } from "../../../local-runtime-idle";
import { CodexAppServerAdapter } from "../app-server-adapter";

it.skipIf(process.platform === "win32" || process.env.CODEX_TEST === "0")(
  "retires a saved turn in the bundled Codex and sends its answer back through the resumed thread", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-idle-codex-")));
    const cwd = path.join(root, "work"), home = path.join(root, "home"), codex = path.join(root, "codex");
    const history: boolean[] = [];
    const marker = "fixture-answer-from-first-runtime";
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; }).on("end", () => {
        if (request.method !== "POST") { response.writeHead(404).end(); return; }
        const input = JSON.parse(body).input as { role?: string; content?: { text?: string }[] }[];
        history.push(input.some(entry => entry.role === "assistant" && entry.content?.some(part => part.text === marker)));
        const item = { type: "message", id: "msg_" + history.length, role: "assistant", status: "completed",
          content: [{ type: "output_text", text: history.length === 1 ? marker : "done", annotations: [] }] };
        const answer = { id: "resp_" + history.length, object: "response", status: "completed", output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const [type, data] of [
          ["response.created", { response: { ...answer, status: "in_progress", output: [] } }],
          ["response.output_item.added", { output_index: 0, item }],
          ["response.output_item.done", { output_index: 0, item }],
          ["response.completed", { response: answer }],
        ] as const) response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        response.end();
      });
    });
    const clocks = new LocalRuntimeClocks();
    const arm = vi.spyOn(clocks, "arm");
    vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
    const adapter = new CodexAppServerAdapter({
      projectRoot: cwd, sessionDirRoot: path.join(root, "sessions"), mcpServers: [],
      localRuntimeClocks: clocks, localRuntimeIdle: () => true,
      emit: { onSessionUpdate: vi.fn(), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(),
        onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
    });
    try {
      await Promise.all([cwd, home, codex].map(folder => mkdir(folder)));
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      await writeFile(path.join(codex, "config.toml"), `model_provider="local"
[model_providers.local]
name="local"
base_url="${url}"
wire_api="responses"
env_key="FIXTURE"
requires_openai_auth=false
supports_websockets=false
`);
      const { session: { sessionId } } = await adapter.newSession({ cwd, env: {
        HOME: home, CODEX_HOME: codex, FIXTURE: "fixture", OPENAI_MODEL: "gpt-5.6-luna",
        ZEROS_PERMISSION_MODE: "read-only", LANG: "C", TMPDIR: tmpdir(),
      } });
      const send = () => adapter.prompt({ sessionId, prompt: [{ type: "text", text: "continue" }] });
      const before = adapter["sessions"].get(sessionId)!;
      expect(before.runtime.binarySource.source).toBe("bundled");
      expect(await send()).toMatchObject({ stopReason: "end_turn" });
      const [id, eligible, confirm, retire] = arm.mock.calls.at(-1)!;
      await vi.waitFor(() => expect(eligible()).toBe(true), { timeout: 10_000 });
      expect(await confirm()).toBe(true);
      expect(eligible()).toBe(true);
      clocks.cancel(id);
      retire();
      await before.idleStop;
      expect(await send()).toMatchObject({ stopReason: "end_turn" });
      const after = adapter["sessions"].get(sessionId)!;
      expect(after.runtime).not.toBe(before.runtime);
      expect(after.threadId).toBe(before.threadId);
      expect(history).toEqual([false, true]);
    } finally {
      await adapter.dispose();
      server.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60_000);
