import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { QuestionRequest, RequestPermissionRequest, SessionNotification } from "@zeros/protocol/agent-events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HostAgentEvent } from "../adapter";
import { HostAgentSessions, type HostChatChoices, type HostSessionEvents, type HostSessionGateway } from "../agent-sessions";
import { ClaudeSdkAdapter } from "../../agents/adapters/claude-sdk/adapter";
import { resolveClaudeCli } from "../../agents/adapters/claude-sdk/binary-resolver";

/**
 * Opt-in: ZEROS_TEST_CLAUDE_SDK=1 runs a host chat's plan through the real
 * Claude adapter and the pinned Claude Code, against a loopback model with no
 * login: that its two questions at once reach the person and their answers
 * reach Claude, and that it carries out a plan that a person on a controller
 * approved in the mode the chat was in before.
 */
const run = process.env.ZEROS_TEST_CLAUDE_SDK === "1" && process.platform !== "win32";

type Step = { name: string; input: Record<string, unknown> };
let root: string;
let checkout: string;
let model: Server;
let modelUrl: string;
let script: Step[] = [];
const results: string[] = [];

beforeAll(async () => {
  if (!run) return;
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "host-claude-plan-")));
  checkout = path.join(root, "checkout");
  mkdirSync(path.join(root, "home", ".claude"), { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  writeFileSync(path.join(checkout, "README.md"), "before\n");
  model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (!req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: unknown[]; messages: Array<{ content: unknown }> };
    const last = body.messages.at(-1)?.content;
    if (Array.isArray(last)) for (const block of last as Array<{ type: string; content?: unknown }>)
      if (block.type === "tool_result") results.push(JSON.stringify(block.content));
    // Side requests, such as a title, get text and leave the script alone.
    const next = body.tools?.length ? script.shift() : undefined;
    // The CLI chooses a different plan filename for each session. Write
    // through the provider's tool, constrained to this fixture's plan folder.
    if (next?.name === "Write") {
      const name = /\.claude\/plans\/([a-zA-Z0-9_-]+\.md)/.exec(JSON.stringify(body))?.[1];
      if (name) next.input.file_path = path.join(root, "home", ".claude", "plans", name);
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, fields: object = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    event("message_start", { message: { id: `msg_${results.length}_${script.length}`, type: "message", role: "assistant", model: "claude-haiku-4-5",
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
    event("content_block_start", { index: 0, content_block: next ? { type: "tool_use", id: `toolu_${script.length}`, name: next.name, input: {} } : { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text: "done" } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    event("message_stop");
    res.end();
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
}, 60_000);

afterAll(() => {
  if (!run) return;
  model?.close();
  model?.closeAllConnections();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe.runIf(run)("a host chat's plan, with the pinned Claude Code", () => {
  it.each([
    ["Manual: the edit after it asks, and a denied edit changes nothing", null, true], ["Accept Edits, where the chat was before: the edit after it doesn't ask", "accept-edits", false],
  ] as const)("asks while it plans, then carries out the approved plan in %s", async (_name, before, asks) => {
    writeFileSync(path.join(checkout, "README.md"), "before\n");
    results.length = 0;
    const cli = resolveClaudeCli().path;
    if (!cli) throw new Error("The pinned Claude Code runtime is not installed.");
    const home = path.join(root, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
    const env = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_API_KEY: "offline",
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const question = { header: "Tone", multiSelect: false, options: [{ label: "Formal", description: "For customers" }, { label: "Casual", description: "For us" }] };
    script = [
      { name: "AskUserQuestion", input: { questions: [{ question: "Which tone?", ...question }, { question: "Which parts?", ...question, multiSelect: true, options: [{ label: "Head", description: "First" }, { label: "Body", description: "Rest" }] }] } },
      { name: "Write", input: { content: "1. Change README.md." } },
      { name: "ExitPlanMode", input: {} },
      { name: "Edit", input: { file_path: path.join(checkout, "README.md"), old_string: "before", new_string: "after" } },
    ];
    // Each mode Claude reports for the session, each tool it asks about, and each mode the host sets, in order.
    const timeline: string[] = [];
    let events!: HostSessionEvents;
    const adapter = new ClaudeSdkAdapter({
      projectRoot: root, mcpServers: [], sessionDirRoot: path.join(root, "sessions"), personAnswersPermissions: true,
      emit: {
        onSessionUpdate: (agent: string, notification: SessionNotification) => {
          if (notification.update.sessionUpdate === "current_mode_update") timeline.push(`mode:${notification.update.currentModeId}`);
          events.onSessionUpdate(agent, notification);
        },
        onPermissionRequest: (agent: string, id: string, request: RequestPermissionRequest) => {
          timeline.push(`ask:${request.toolCall.title}`);
          events.onPermissionRequest(agent, id, request);
        },
        onQuestionRequest: (agent: string, id: string, request: QuestionRequest) => {
          timeline.push(`question:${request.questions.length}`);
          events.onQuestionRequest(agent, id, request);
        },
        onAgentStderr: () => {}, onAgentExit: () => {},
      } as never,
    });
    // The Local gateway's part, reduced to this one adapter: what a host's sessions call.
    const gateway: HostSessionGateway = {
      newSession: async (_agent, opts) => {
        const { session } = await adapter.newSession({ cwd: opts.cwd, env: { ...env, ...opts.env }, cliBinary: opts.cliBinary });
        opts.onExecutionCreated?.(session.sessionId);
        return { sessionId: session.sessionId, modes: session.modes };
      },
      loadSession: async () => { throw new Error("No binding in this test."); },
      prompt: (_agent, sessionId, prompt, turnId) => adapter.prompt({ sessionId, prompt: prompt as never, ...(turnId ? { turnId } : {}) }),
      cancel: (_agent, sessionId) => adapter.cancel({ sessionId }),
      endSession: async () => {},
      setMode: async (_agent, sessionId, modeId) => {
        timeline.push(`set:${modeId}`);
        await adapter.setMode({ sessionId, modeId });
      },
      setModel: (_agent, sessionId, value) => adapter.setModel({ sessionId, model: value }),
      updateConfig: async (_agent, sessionId, env) => { await adapter.updateConfig({ sessionId, env }); },
      currentAgentInitialize: () => adapter.initialize(),
      answerPermission: (permissionId, response) => { adapter.respondToPermission({ permissionId, response }); return true; },
      answerQuestion: (questionId, response) => { adapter.respondToQuestion({ questionId, response }); return true; },
      dispose: () => adapter.dispose(),
    };
    const saved: Record<string, { modeId: string | null; modelId: string | null }> = { "chat-1": { modeId: "plan", modelId: null } };
    let earlier: string | null = before;
    const choices: HostChatChoices = {
      get: chatId => saved[chatId] ?? { modeId: null, modelId: null },
      set: (chatId, choice) => { saved[chatId] = { ...(saved[chatId] ?? { modeId: null, modelId: null }), ...choice }; },
      beforePlan: { get: () => earlier, set: (_chatId, modeId) => { earlier = modeId; } },
    };
    const published: HostAgentEvent[] = [];
    const sessions: HostAgentSessions = new HostAgentSessions(
      routed => { events = routed; return gateway; },
      () => ({ provider: "claude", source: "installed", executable: cli, sha256: "0".repeat(64), version: "2.1.341" }),
      event => {
        published.push(event);
        if (event.kind === "question") sessions.answer(event.providerRequestId, "question", { answers: [{ choices: [1] }, { choices: [0, 1] }] });
        // The person on the controller approves the plan and denies the edit.
        if (event.kind === "permission")
          queueMicrotask(() => sessions.answer(event.providerRequestId, "permission", { decision: event.title.startsWith("ExitPlanMode") ? "allow" : "deny" }));
      },
      () => {}, home, undefined, undefined, () => {}, choices,
    );
    try {
      expect(sessions.start({
        chatId: "chat-1", turnId: "00000000-0000-4000-8000-000000000001", provider: "claude", cwd: checkout, nativeWorkspaceId: "ws-1",
        prompt: "Plan, then change README.md.", authorize: () => true, mayActFreely: () => !asks,
      })).toBe(true);
      await vi.waitFor(() => expect(published.some(event => event.kind === "done")).toBe(true), { timeout: 90_000, interval: 100 });
    } finally {
      await sessions.stop();
      vi.unstubAllEnvs();
    }
    console.log(`Claude plan exit on a host: ${timeline.join(" ")}`);
    // All of them reached the person: both questions as one, then the plan, and the edit after it.
    expect(timeline.filter(entry => /^(question|ask):/.test(entry))).toEqual(["question:2", "ask:ExitPlanMode", ...(asks ? ["ask:Edit"] : [])]);
    expect(published.find(event => event.kind === "question")).toMatchObject({ questions: [
      { prompt: "Which tone?", choices: [{ label: "Formal", description: "For customers" }, { label: "Casual" }], several: false, other: true },
      { prompt: "Which parts?", choices: [{ label: "Head" }, { label: "Body" }], several: true, other: true },
    ] });
    expect(results[0]).toContain("Which tone? \u2192 Casual");
    expect(results[0]).toContain("Which parts? \u2192 Head, Body");
    expect(readFileSync(path.join(checkout, "README.md"), "utf8")).toBe(asks ? "before\n" : "after\n");
    expect([saved["chat-1"]!.modeId, earlier]).toEqual([before, null]);
    // Into that mode for the rest of the turn, and out of it with its end.
    if (!asks) return expect(timeline.filter(entry => entry.startsWith("mode:")).slice(-2)).toEqual(["mode:accept-edits", "mode:default"]);
    // Claude left the plan for Default itself, or the host put it there, before the edit; never a mode that doesn't ask.
    const edit = timeline.indexOf("ask:Edit");
    expect(timeline.slice(0, edit).filter(entry => entry.startsWith("mode:")).at(-1)).toBe("mode:default");
    expect(timeline.filter(entry => /^(mode|set):(accept-edits|acceptEdits|auto|bypass)/.test(entry))).toEqual([]);
    // The denied edit's result reached the model; the chat doesn't plan again.
    expect(results.at(-1)).toMatch(/denied/i);
  }, 120_000);
});
