import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { addresses } from "../../shared/__tests__/network-fixture";
import { LocalRuntimeClocks } from "../../../local-runtime-idle";
import { CodexAppServerAdapter } from "../app-server-adapter";

it.skipIf(process.platform === "win32" || process.env.CODEX_TEST === "0").each(
  ["finished", "network", "loaded", "archived", "stop", "stop after answer", "error"],
)(
  "checks durable Local retirement in the bundled Codex (%s)", async ending => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-idle-codex-")));
    const cwd = path.join(root, "work"), home = path.join(root, "home"), codex = path.join(root, "codex");
    const history: boolean[] = [];
    const stoppedInput = "interrupted-fixture-input";
    const received: boolean[] = [];
    let reached!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; });
    const marker = "fixture-answer-from-first-runtime";
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; }).on("end", () => {
        if (request.method !== "POST") { response.writeHead(404).end(); return; }
        const input = JSON.parse(body).input as { role?: string; content?: { text?: string }[] }[];
        history.push(input.some(entry => entry.role === "assistant" && entry.content?.some(part => part.text === marker)));
        received.push(body.includes(stoppedInput));
        if (body.includes(stoppedInput) && !body.includes("follow-up")) {
          if (ending === "error") response.writeHead(400, { "content-type": "application/json" })
            .end(JSON.stringify({ error: { message: "fixture failure", type: "invalid_request_error" } }));
          reached();
          return;
        }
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
    const network = ending === "network" ? addresses({ en0: ["192.0.2.1"] }) : undefined;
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
      const options = { cwd, env: {
        HOME: home, CODEX_HOME: codex, FIXTURE: "fixture", OPENAI_MODEL: "gpt-5.6-luna",
        ZEROS_PERMISSION_MODE: "read-only", LANG: "C", TMPDIR: tmpdir(),
      } };
      const { session: { sessionId } } = await adapter.newSession(options);
      expect(arm).not.toHaveBeenCalled();
      const send = (text: string) => adapter.prompt({ sessionId, prompt: [{ type: "text", text }] });
      let before = adapter["sessions"].get(sessionId)!;
      expect(before.runtime.binarySource.source).toBe("bundled");
      if (ending !== "stop") expect(await send("first")).toMatchObject({ stopReason: "end_turn" });
      if (ending === "loaded" || ending === "archived") {
        if (ending === "archived") {
          await before.runtime.request("thread/archive", { threadId: before.threadId });
          await adapter.disposeSession(sessionId);
        } else {
          const { thread } = await before.runtime.request<{ thread: { path: string } }>(
            "thread/read", { threadId: before.threadId, includeTurns: false });
          await adapter.disposeSession(sessionId);
          // Enlarge the displayed transcript without changing the model input.
          const lines = (await readFile(thread.path, "utf8")).split("\n");
          const index = lines.findIndex(line => line.includes('"item_completed"') && line.includes(marker));
          expect(index).toBeGreaterThan(-1);
          const padding = "x".repeat(64 * 1024);
          lines.splice(index, 0, ...Array.from({ length: 144 }, (_, i) =>
            lines[index].replace("msg_1", `previous-${i}`).replace(marker, padding)));
          await writeFile(thread.path, lines.map((line, i) => line.replace(/"ordinal":\d+/, `"ordinal":${i}`)).join("\n"));
        }
        const originalId = before.threadId;
        arm.mockClear();
        await adapter.loadSession({ ...options, sessionId: before.threadId, executionId: sessionId });
        before = adapter["sessions"].get(sessionId)!;
        expect(before.threadId).toBe(originalId);
        await vi.waitFor(() => expect(arm).toHaveBeenCalled(), { timeout: 10_000 });
      } else if (ending.startsWith("stop")) {
        arm.mockClear();
        const pending = send(stoppedInput);
        await started;
        await adapter.cancel({ sessionId });
        expect(await pending).toMatchObject({ stopReason: "cancelled" });
        // The real orphan interrupt window remains active for a few seconds.
        expect(before.postCancelInterruptUntil).toBeGreaterThan(0);
      } else if (ending === "error") {
        arm.mockClear();
        await expect(send(stoppedInput)).rejects.toThrow();
        await vi.waitFor(async () => expect(await before.runtime.request("thread/read",
          { threadId: before.threadId, includeTurns: false })).toMatchObject({ thread: { status: { type: "systemError" } } }));
        expect(arm).not.toHaveBeenCalled();
        return;
      }
      expect(arm).toHaveBeenCalled();
      if (network) {
        network.set({ en0: ["198.51.100.1"] });
      } else {
        const [id, eligible, confirm, retire] = arm.mock.calls.at(-1)!;
        const now = Date.now;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 1_800_000);
        try {
          await vi.waitFor(() => expect(eligible()).toBe(true), { timeout: 10_000 });
          expect(await confirm()).toBe(true);
          expect(eligible()).toBe(true);
        } finally { clock.mockRestore(); }
        clocks.cancel(id);
        retire();
        await before.idleStop;
      }
      expect(await send("follow-up")).toMatchObject({ stopReason: "end_turn" });
      const after = adapter["sessions"].get(sessionId)!;
      expect(after.runtime).not.toBe(before.runtime);
      expect(after.threadId).toBe(before.threadId);
      expect(history).toEqual(ending === "stop after answer" ? [false, true, true] : [false, ending !== "stop"]);
      expect(received.at(-1)).toBe(ending.startsWith("stop"));
    } finally {
      await adapter.dispose();
      server.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60_000);
