import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ClaudeDriver } from "../drivers/claude/driver";
import { CodexDriver } from "../drivers/codex/driver";

function claude(res: ServerResponse, reset: number) {
  res.writeHead(200, { "content-type": "text/event-stream",
    "anthropic-ratelimit-unified-status": "allowed_warning", "anthropic-ratelimit-unified-reset": reset,
    "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-utilization": "0.9",
    "anthropic-ratelimit-unified-5h-reset": reset, "anthropic-ratelimit-unified-5h-surpassed-threshold": "0.9" });
  const event = (type: string, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event("message_start", { message: { id: "msg_test", role: "assistant", type: "message", model: "fixture", content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
  event("message_stop");
  res.end();
}

function codex(res: ServerResponse, reset: number) {
  res.writeHead(200, { "content-type": "text/event-stream", "x-codex-primary-used-percent": "90",
    "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": reset });
  const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event("response.created", { response: { id: "resp_test" } });
  event("response.output_item.done", { item: { id: "msg_test", type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] } });
  event("response.completed", { response: { id: "resp_test", status: "completed", output: [] } });
  res.end();
}

it.each(["claude", "codex"])("reads a warning from the pinned %s program against a loopback provider", async provider => {
  const home = await mkdtemp(join(tmpdir(), "plan-usage-"));
  const reset = Math.floor(Date.now() / 1000) + 3600;
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST" || !req.url?.startsWith(provider === "claude" ? "/v1/messages" : "/v1/responses"))
      return void res.writeHead(404).end();
    requests++;
    (provider === "claude" ? claude : codex)(res, reset);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const environment = { HOME: home, PATH: process.env.PATH };
  const driver = provider === "claude" ? new ClaudeDriver({ environment }) : new CodexDriver({ environment });
  const onPlanUsage = vi.fn();
  const events: unknown[] = [];
  try {
    await mkdir(join(home, ".claude"));
    await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: base,
      HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1",
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }));
    driver.onEvent(event => events.push(event));
    await driver.open({ cwd: home, sessionId: "limits", onPlanUsage, onLog: () => {},
      ...(provider === "claude" ? { oauthToken: "offline-placeholder", model: "claude-sonnet-4-6" }
        : { proxy: { baseUrl: base + "/v1", token: "offline-placeholder" }, model: "gpt-5.4" }) });
    await driver.prompt([{ type: "text", text: "Reply OK" }]);
    expect(requests).toBeGreaterThan(0);
    expect(onPlanUsage).toHaveBeenCalledWith({ provider, plan: null,
      observedAt: expect.any(Number), windows: [{ id: "five-hour", usedPercent: 90, resetsAt: reset * 1000 }] });
    expect(JSON.stringify(events)).not.toMatch(/usedPercent|cycleId|utilization/);
  } finally {
    server.closeAllConnections();
    server.close();
    await driver.dispose();
    await rm(home, { force: true, recursive: true, maxRetries: 5 });
  }
}, 30000);
