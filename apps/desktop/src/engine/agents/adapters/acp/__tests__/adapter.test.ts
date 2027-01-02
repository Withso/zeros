import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentBlock, RequestPermissionResponse, SessionNotification, SessionUpdate } from "@zeros/protocol/agent-events";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import { setupPromptNote } from "@zeros/protocol/workspace-read-tools";
import { providerBindingForResume } from "@zeros/protocol/identities";
import { resolveAgentCapabilityPorts } from "../../../capabilities";
import type { AgentGatewayEvents } from "../../../types";
import { acpCredentialSnapshot, acpCredentialUnavailable, providerCredential, seedProviderCredentials } from "../../../provider-credentials";
import { antigravityProvider } from "../../antigravity/provider";
import type { AcpProviderDescriptor, AcpSessionGuard } from "../descriptor";
import { readProcesses } from "../../shared/processes";
import { openCodeDescriptor } from "../../opencode/descriptor";
import { acpManifestEntry, createAcpAdapter, discoverAcpSessionOptions } from "../index";

const fixture = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url));
const extensionMetadata = { "opencode/child-session-updates": true };
const permissionPosture = "zeros.permissionPosture";
const emptyCredentials = { claude: null, codex: null, cursor: null, cursorSubscription: null };
let cwd: string;
let dispose: (() => Promise<void>) | undefined;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "zeros-acp-chat-"));
  dispose = undefined;
});
afterEach(async () => {
  vi.useRealTimers();
  try { await dispose?.(); }
  finally {
    seedProviderCredentials(emptyCredentials);
    await rm(cwd, { recursive: true, force: true });
  }
});

function advanceDeadlineAndRestoreTimers(delayMs: number) {
  vi.advanceTimersByTime(delayMs);
  // Native process shutdown starts in a microtask and must keep its real timers.
  vi.useRealTimers();
}

interface Call {
  pid: number;
  shellPid?: number;
  method: string;
  configId?: string;
  value?: string | boolean;
  command?: string;
  types?: string[];
  wirePrompt?: ContentBlock[];
  wireKeys?: string[];
  sessionId?: string;
  revision?: string;
  clientCapabilities?: Record<string, unknown>;
  clientInfo?: { name: string; title?: string; version: string };
  servers?: Array<{ name: string; envNames?: string[]; headerNames?: string[] }>;
  outcome?: RequestPermissionResponse["outcome"];
}

async function calls(): Promise<Call[]> {
  const text = await readFile(join(cwd, "calls.jsonl"), "utf8");
  return text.trim().split("\n").map(line => JSON.parse(line) as Call);
}

function messageChunk(text: string) {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

const bindTask: NonNullable<AcpProviderDescriptor["onSessionUpdate"]> = (update, context) => {
  if (update.name !== "task" || update.kind !== "think" || typeof update.toolCallId !== "string") return;
  const rawOutput = update.rawOutput as { metadata?: { sessionId?: string } } | undefined;
  if (rawOutput?.metadata?.sessionId) context.bindChild(rawOutput.metadata.sessionId, update.toolCallId);
};

function permissionChild(tool: Record<string, unknown>) {
  const meta = tool._meta as Record<string, unknown> | undefined;
  const sessionId = meta?.["fixture/child-session"];
  return typeof sessionId === "string" ? sessionId : undefined;
}

function setup(descriptor: Partial<AcpProviderDescriptor> = {}, authenticationContext?: () => string) {
  const provider: AcpProviderDescriptor = {
    id: "fixture", name: "Fixture", description: "Test agent", docsUrl: "", processModel: "per-chat", followUp: "queue",
    authProbe: { kind: "file", paths: [] }, loginCommand: { binary: "", args: [] },
    runtime: { version: "1.0.0", minimumVersion: "1.0.0", targets: {} },
    launch: ({ cwd, env }) => ({ cwd, env: { FIXTURE_AUDIT: "1", ...env }, args: [fixture] }),
    notifications: {
      "fixture/child": (params, context) => {
        const { childSessionId, parentToolId } = params as { childSessionId: string; parentToolId: string };
        context.bindChild(childSessionId, parentToolId);
      },
      "opencode/session/child_update": (params, context) => {
        const event = params as { childSessionId: string } & (
          | { type: "update"; update: Record<string, unknown> }
          | { type: "status"; status: string }
        );
        if (event.type === "update") context.forwardChildUpdate(event.childSessionId, event.update);
        else if (event.status === "completed") context.finishChild(event.childSessionId);
      },
    },
    ...descriptor,
  };
  const emit = {
    onSessionUpdate: vi.fn<AgentGatewayEvents["onSessionUpdate"]>(),
    onPermissionRequest: vi.fn<AgentGatewayEvents["onPermissionRequest"]>(),
    onPermissionSettled: vi.fn<NonNullable<AgentGatewayEvents["onPermissionSettled"]>>(),
    onQuestionRequest: vi.fn<AgentGatewayEvents["onQuestionRequest"]>(),
    onAgentExit: vi.fn<AgentGatewayEvents["onAgentExit"]>(),
    onAgentStderr: vi.fn<AgentGatewayEvents["onAgentStderr"]>(),
  };
  const ctx = { projectRoot: cwd, sessionDirRoot: cwd, authenticationContext, emit, mcpServers: [] };
  const adapter = createAcpAdapter(ctx, provider);
  dispose = () => adapter.dispose();
  const opts = { cwd, executionId: "owner-a", cliBinary: process.execPath };
  const events = (): SessionNotification[] => emit.onSessionUpdate.mock.calls.map(([, event]) => event);
  const updates = (): SessionUpdate[] => events().map(event => event.update);
  const prompt = (text: string, { turnId = "turn-a", attachments = [] }: { turnId?: string; attachments?: ContentBlock[] } = {}) =>
    adapter.prompt({ sessionId: opts.executionId, turnId, prompt: [{ type: "text", text }, ...attachments] });
  async function control(action: "wake" | "parent-wake" | "release" | "release-resume" | "disconnect" | "close-stdout" | "late-gate" | "heartbeat" | "finish", targetPid?: number) {
    const pid = targetPid ?? (await calls()).find(call => call.method === "initialize")!.pid;
    await writeFile(join(cwd, action + "-" + pid), "");
  }
  return { adapter, opts, prompt, events, updates, control, emit, ctx, provider };
}

function completionNotice(turnId: string) {
  return {
    sessionUpdate: "error_notice", noticeId: `fixture-completion-${turnId}`,
    severity: "warning", recoverable: true, display: "quiet", message: "Command completed",
  } as const;
}

const commandWireFixture = { FIXTURE_COMMAND_CATALOG: "1", FIXTURE_CAPTURE_PROMPT: "1" };
const gatewayPrefix: ContentBlock[] = [
  { type: "text", text: "<system_instruction>Fixture orientation</system_instruction>", annotations: { priority: 0.5 } },
  { type: "text", text: "Fixture workspace context" },
];
const assistantContext: ContentBlock[] = [
  { type: "text", text: "<system_instruction>Fixture orientation</system_instruction>", annotations: { priority: 0.5, audience: ["assistant"] } },
  { type: "text", text: "Fixture workspace context", annotations: { audience: ["assistant"] } },
];
const fixtureSlash = { type: "text", text: '/fixture  --label "two words"' } as const;
const fixtureAttachments: ContentBlock[] = [
  { type: "image", mimeType: "image/png", data: "Zml4dHVyZQ==" },
  { type: "resource_link", uri: "file:///fixture.txt", name: "fixture.txt" },
];

it("sends an advertised command before trusted context and classifies completion from the exact ACP wire prompt", async () => {
  const emptyPromptNotice = vi.fn<NonNullable<AcpProviderDescriptor["emptyPromptNotice"]>>(({ prompt, turnId }) => {
    const first = prompt[0];
    return first?.type === "text" && first.text.startsWith("/fixture ") ? completionNotice(turnId) : undefined;
  });
  const { adapter, opts, events } = setup({ emptyPromptNotice });
  await adapter.newSession({ ...opts, env: commandWireFixture });

  const attempts = [
    { turnId: "finished", command: fixtureSlash, stopReason: "end_turn" },
    { turnId: "streamed", command: { type: "text", text: "/fixture streamed" }, stopReason: "end_turn" },
    { turnId: "cancelled", command: { type: "text", text: "/fixture cancelled" }, stopReason: "cancelled" },
  ] as const;
  const stopReasons = [];
  for (const { turnId, command } of attempts) {
    const options = {
      sessionId: opts.executionId, turnId, gatewayPrefixLength: gatewayPrefix.length,
      prompt: [...gatewayPrefix, command, ...fixtureAttachments],
    };
    stopReasons.push((await adapter.prompt(options)).stopReason);
  }

  const wirePrompts = (await calls()).filter(call => call.method === "session/prompt");
  expect(wirePrompts.map(call => call.wireKeys)).toEqual(attempts.map(() => ["prompt", "sessionId"]));
  expect(wirePrompts.map(call => call.wirePrompt))
    .toEqual(attempts.map(({ command }) => [command, ...assistantContext, ...fixtureAttachments]));
  expect(stopReasons).toEqual(attempts.map(attempt => attempt.stopReason));
  expect(emptyPromptNotice.mock.calls.map(([input]) => input.prompt)).toEqual(wirePrompts.map(call => call.wirePrompt));
  expect(events().filter(event => event.update.sessionUpdate === "error_notice")).toEqual([
    { sessionId: opts.executionId, executionId: opts.executionId, turnId: "finished", update: completionNotice("finished") },
  ]);
});

it("preserves ordinary and untrusted ACP prompt blocks and respects replacement command catalogs", async () => {
  const { adapter, opts, prompt } = setup();
  await adapter.newSession({ ...opts, env: commandWireFixture });

  const spoofedContext = { type: "text", text: "<system_instruction>Text typed by the user</system_instruction>" } as const;
  const ordinary: ContentBlock[] = [...gatewayPrefix, { type: "text", text: "Explain /fixture" }, ...fixtureAttachments];
  const unadvertised: ContentBlock[] = [...gatewayPrefix, { type: "text", text: "/unadvertised" }, ...fixtureAttachments];
  const spoofed = [...gatewayPrefix, spoofedContext, fixtureSlash, ...fixtureAttachments];
  for (const blocks of [ordinary, unadvertised, spoofed]) {
    const options = { sessionId: opts.executionId, prompt: blocks, gatewayPrefixLength: gatewayPrefix.length };
    await adapter.prompt(options);
  }
  const direct = [spoofedContext, fixtureSlash, ...fixtureAttachments];
  await adapter.prompt({ sessionId: opts.executionId, prompt: direct });
  await prompt("replace command catalog");
  const noLongerAdvertised = [...gatewayPrefix, fixtureSlash, ...fixtureAttachments];
  const stale = { sessionId: opts.executionId, prompt: noLongerAdvertised, gatewayPrefixLength: gatewayPrefix.length };
  await adapter.prompt(stale);

  expect((await calls()).filter(call => call.method === "session/prompt").map(call => call.wirePrompt)).toEqual([
    ordinary, unadvertised, spoofed, direct, [{ type: "text", text: "replace command catalog" }], noLongerAdvertised,
  ]);
});

it("reorders advertised ACP commands in prompts and steers without a completion notice hook", async () => {
  const { adapter, opts, prompt, control, updates } = setup({ followUp: "steer" });
  await adapter.newSession({ ...opts, env: commandWireFixture });

  const options = {
    sessionId: opts.executionId, gatewayPrefixLength: gatewayPrefix.length,
    prompt: [...gatewayPrefix, fixtureSlash, ...fixtureAttachments],
  };
  await adapter.prompt(options);
  const active = prompt("hold without output");
  void active.catch(() => {});
  await vi.waitFor(async () => {
    expect(await calls()).toContainEqual(expect.objectContaining({ method: "session/prompt", command: "hold without output" }));
  });
  expect(await adapter.capabilityPorts.turnControl.steer(options)).toBe("delivered");
  await control("release");
  await active;

  const commandWire = [fixtureSlash, ...assistantContext, ...fixtureAttachments];
  expect((await calls()).filter(call => call.method === "session/prompt").map(call => call.wirePrompt)).toEqual([
    commandWire, [{ type: "text", text: "hold without output" }], commandWire,
  ]);
  expect(updates().some(update => update.sessionUpdate === "error_notice")).toBe(false);
});

it("projects negotiated ACP command kinds and preserves malformed or unclassified rows", async () => {
  const rows = [
    { name: "search", description: "Search" },
    { name: "deploy", description: "Deploy", kind: "skill" },
    { name: "comment", description: "Comment", kind: "unrecognized", input: { hint: "text" } },
    { name: "review", description: "Review" },
  ];
  const version = "3.4.5";
  const project: NonNullable<AcpProviderDescriptor["onSessionUpdate"]> = (update, context) => {
    if (update.sessionUpdate === "available_commands_update" && context.runtimeVersion === version) {
      update.availableCommands = [{ ...rows[0], kind: "command" }, ...rows.slice(1)];
    }
  };
  const { adapter, opts, updates } = setup({ onSessionUpdate: project });
  await adapter.newSession({ ...opts, env: {
    FIXTURE_COMMAND_CATALOG: JSON.stringify(rows), FIXTURE_RUNTIME_VERSION: version,
  } });
  const catalog = updates().find(update => update.sessionUpdate === "available_commands_update")?.availableCommands;
  expect(catalog).toEqual([
    { ...rows[0], kind: "command" }, rows[1], { name: "comment", description: "Comment", input: { hint: "text" } }, rows[3],
  ]);
  expect(catalog?.slice(2).every(command => !Object.hasOwn(command, "kind"))).toBe(true);
});

it("snapshots the native command catalog and exact prompt before emitting an owned quiet completion", async () => {
  const emptyPromptNotice = vi.fn<NonNullable<AcpProviderDescriptor["emptyPromptNotice"]>>(input =>
    input.availableCommands.some(command => command.name === "fixture") ? completionNotice(input.turnId) : undefined,
  );
  const { adapter, opts, prompt, events } = setup({ emptyPromptNotice });
  await adapter.newSession({ ...opts, env: { FIXTURE_COMMAND_CATALOG: "1", FIXTURE_RUNTIME_VERSION: "2.4.4" } });
  await prompt("child state", { turnId: "child-turn" });
  const attachment = { type: "resource_link", uri: "file:///fixture.txt", name: "fixture.txt" } as const;
  await prompt("replace command catalog", { attachments: [attachment] });
  await prompt("empty", { turnId: "next-turn" });

  expect(emptyPromptNotice).toHaveBeenNthCalledWith(2, {
    runtimeVersion: "2.4.4", availableCommands: [{ name: "fixture", description: "Run fixture" }],
    prompt: [{ type: "text", text: "replace command catalog" }, attachment], turnId: "turn-a",
  });
  expect(emptyPromptNotice).toHaveBeenNthCalledWith(3, expect.objectContaining({ availableCommands: [], turnId: "next-turn" }));
  expect(events().filter(event => event.update.sessionUpdate === "error_notice")).toEqual([
    { sessionId: opts.executionId, executionId: opts.executionId, turnId: "turn-a", update: completionNotice("turn-a") },
  ]);
});

it("does not emit a quiet completion after activity, usage, permissions, failure, refusal or cancellation", async () => {
  const emptyPromptNotice = vi.fn<NonNullable<AcpProviderDescriptor["emptyPromptNotice"]>>(input => completionNotice(input.turnId));
  const { adapter, opts, prompt, updates, emit } = setup({ emptyPromptNotice });
  await adapter.newSession({ ...opts, env: { FIXTURE_CANCEL_END_TURN: "1" } });
  for (const text of ["Hello", "zero usage", "usage only", "refusal"]) await prompt(text, { turnId: text });
  await expect(prompt("request failure", { turnId: "request-failure" })).rejects.toThrow("could not complete");
  const gated = prompt("gate", { turnId: "gate" });
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, permissionId] = emit.onPermissionRequest.mock.calls[0]!;
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "selected", optionId: "this-edit" } },
  })).toBe(true);
  expect((await gated).stopReason).toBe("end_turn");
  const cancelled = prompt("hold without output", { turnId: "cancelled" });
  await vi.waitFor(async () => {
    expect(await calls()).toContainEqual(expect.objectContaining({ method: "session/prompt", command: "hold without output" }));
  });
  await adapter.cancel({ sessionId: opts.executionId });
  await cancelled;

  expect(emptyPromptNotice).toHaveBeenCalledTimes(7);
  expect(emptyPromptNotice).toHaveBeenCalledWith(expect.objectContaining({ runtimeVersion: undefined }));
  expect(updates().filter(update => update.sessionUpdate === "error_notice")).toEqual([]);
});

it("preserves typed tool lifecycle, diff, shell output, artifact and slash commands through stdio", async () => {
  const { adapter, opts, prompt, updates, emit } = setup({ outputTokens: "includes-thought" });
  const { session, initialize } = await adapter.newSession(opts);
  expect(session.providerBinding?.resumeId).toBeTruthy();
  expect(session.providerBinding?.resumeId).not.toBe(opts.executionId);
  expect(initialize.agentCapabilities?.promptCapabilities).toMatchObject({ image: true, embeddedContext: true });
  const handshake = (await calls()).find(call => call.method === "initialize");
  expect(handshake?.clientInfo).toMatchObject({ name: "zeros", version: expect.any(String) });
  expect(handshake?.clientCapabilities).toEqual({});
  const { stopReason } = await prompt("matrix", { attachments: [
    { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
    { type: "resource", resource: { uri: "file:///scratch/input.md", text: "input" } },
  ] });
  expect((await calls()).find(call => call.method === "session/prompt")?.types).toEqual(["text", "image", "resource"]);
  expect(stopReason).toBe("end_turn");
  const output = updates();
  for (const item of [
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } },
    { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review this checkout", input: { hint: "path" } }] },
    { sessionUpdate: "session_info_update", title: "Review notes" },
    { sessionUpdate: "tool_call", toolCallId: "read", status: "in_progress", locations: [{ path: "notes.md", line: 3 }] },
    { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" },
    ...["read", "mcp"].map(kind => ({ sessionUpdate: "tool_call", toolCallId: kind + "-body", kind,
      content: [{ type: "content", content: { type: "text", text: "A nested result" } }] })),
    { sessionUpdate: "tool_call", toolCallId: "edit", kind: "edit", content: [{ type: "diff", path: "notes.md", oldText: "draft", newText: "ready" }] },
    { sessionUpdate: "tool_call", toolCallId: "process", kind: "execute", content: [{ type: "content", content: { type: "text", text: "/scratch" } }] },
    { sessionUpdate: "tool_call", toolCallId: "failed", status: "failed", rawOutput: { message: "missing" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "resource_link", uri: "file:///scratch/plan.md", name: "plan.md" } },
    { sessionUpdate: "usage_update", used: 44, size: 128, cost: { totalCostUsd: 0.01 } },
  ]) expect(output).toContainEqual(expect.objectContaining(item));
  expect(emit.onSessionUpdate.mock.calls.every(([id, event]) => id === "fixture" && event.executionId === opts.executionId)).toBe(true);
});

it.each([
  { outputTokens: "includes-thought", expectedOutput: 8 },
  { outputTokens: "excludes-thought", expectedOutput: 11 },
] as const)("normalizes $outputTokens usage and preserves missing and zero counters", async ({ outputTokens, expectedOutput }) => {
  const { adapter, opts, prompt, updates } = setup({ outputTokens });
  await adapter.newSession(opts);
  const { response } = await prompt("matrix");
  expect(response.usage).toMatchObject({
    accountingVersion: 1, inputTokens: 16, cacheReadTokens: 4, cacheWriteTokens: 2, reasoningTokens: 3, outputTokens: expectedOutput,
  });
  expect(response.usage?.totalCostUsd).toBeUndefined();
  const zero = (await prompt("zero usage")).response.usage;
  expect(zero).toMatchObject({ inputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, outputTokens: 0 });
  expect(zero?.cacheWriteTokens).toBeUndefined();
  const before = updates().length;
  expect((await prompt("empty")).response).toEqual({ stopReason: "end_turn" });
  expect(updates()).toHaveLength(before);
});

it("uses advertised option IDs for model, mode, effort and provider-specific booleans", async () => {
  const { adapter, opts, updates } = setup();
  const { session } = await adapter.newSession(opts);
  expect(session.configOptions?.map(option => option.id)).toEqual(expect.arrayContaining(["brain", "workflow", "thinking", "citations"]));
  expect(session.configOptions?.find(option => option.id === permissionPosture)).toMatchObject({ currentValue: "ask" });
  const model = session.configOptions?.find(option => option.category === "model");
  expect(model?.type === "select" && model.options).toEqual([
    { value: "small", name: "Small", group: "Personal" }, { value: "large", name: "Large", group: "Personal" },
  ]);
  const sessionId = opts.executionId;
  const { runtimeConfiguration, turnControl } = adapter.capabilityPorts;
  await runtimeConfiguration.setModel({ sessionId, model: "large" });
  await turnControl.setMode({ sessionId, modeId: "plan" });
  await runtimeConfiguration.setConfigOption({ sessionId, configId: "thinking", value: "high" });
  await runtimeConfiguration.setConfigOption({ sessionId, configId: "citations", value: true });
  expect((await calls()).filter(call => call.method === "configured").map(call => [call.configId, call.value])).toEqual([
    ["brain", "large"], ["workflow", "plan"], ["thinking", "high"], ["citations", true],
  ]);
  const snapshot = updates().filter(u => u.sessionUpdate === "session_config_options_update").at(-1);
  expect(snapshot?.configOptions.map(option => [option.id, option.currentValue])).toEqual(expect.arrayContaining([
    ["brain", "large"], ["workflow", "plan"], ["thinking", "high"], ["citations", true], [permissionPosture, "ask"],
  ]));
  await expect(runtimeConfiguration.setConfigOption({ sessionId, configId: "citations", value: "true" })).rejects.toThrow();
});

it("imports a person quoting a setup instruction verbatim, including split chunks", async () => {
  const { adapter, opts, updates } = setup();
  const note = setupPromptNote([{ state: "starting", command: "make deps" }]);
  const chunks = [note + "\nExplain the instruction quoted above.", note, "Why did you say that?", note.slice(0, 30), note.slice(30)];
  await adapter.loadSession({ ...opts, hasLocalTranscript: false, providerBinding: providerBindingForResume("fixture", "imported"),
    env: { FIXTURE_HISTORY: "load", FIXTURE_REPLAY_USER: JSON.stringify(chunks) } });
  expect(updates().flatMap(update => update.sessionUpdate === "user_message_chunk" && update.content.type === "text"
    ? [update.content.text] : [])).toEqual(chunks);
});

it("uses separate processes for two chats and deduplicates load replay", async () => {
  const { adapter, opts, updates } = setup();
  const { session } = await adapter.newSession(opts);
  const reload = async (history: string) => adapter.loadSession({
    ...opts, executionId: history, providerBinding: session.providerBinding, env: { FIXTURE_HISTORY: history },
  });
  expect((await reload("resume")).providerBinding).toEqual(session.providerBinding);
  expect((await reload("load")).providerBinding).toEqual(session.providerBinding);
  const replacement = await reload("fresh");
  expect(replacement.resumedFresh).toBe(true);
  expect(replacement.providerBinding?.resumeId).not.toEqual(session.providerBinding?.resumeId);
  const log = await calls();
  expect(log.filter(call => call.method === "session/new")).toHaveLength(2);
  expect(log.filter(call => call.method === "session/load")).toHaveLength(1);
  expect(log.filter(call => call.method === "session/resume")).toHaveLength(1);
  expect(new Set(log.map(call => call.pid)).size).toBe(4);
  expect(updates()).not.toContainEqual(expect.objectContaining({ content: { type: "text", text: "Replayed history" } }));
  expect(updates()).toContainEqual(expect.objectContaining({ sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "loaded", description: "Restored command" }] }));
});

it("loads and deduplicates replay when the advertised resume method is unavailable", async () => {
  const { adapter, opts, updates } = setup();
  const binding = providerBindingForResume("fixture", "saved-native-session");
  const loaded = await adapter.loadSession({
    ...opts, providerBinding: binding, env: { FIXTURE_RESUME_UNAVAILABLE: "1" },
  });
  expect(loaded.providerBinding).toEqual(binding);
  expect(loaded.resumedFresh).not.toBe(true);
  const log = await calls();
  expect(log.filter(call => ["session/resume", "session/load", "session/new"].includes(call.method)).map(call => [call.method, call.sessionId])).toEqual([
    ["session/resume", binding.resumeId], ["session/load", binding.resumeId],
  ]);
  expect(updates()).not.toContainEqual(expect.objectContaining(messageChunk("Replayed history")));
  expect(updates()).not.toContainEqual(expect.objectContaining({ sessionUpdate: "agent_thought_chunk" }));
  expect(updates()).toContainEqual(expect.objectContaining({
    sessionUpdate: "available_commands_update", availableCommands: [{ name: "loaded", description: "Restored command" }],
  }));
});

it("replays native agent chunks when a restored chat has no local transcript", async () => {
  const { adapter, opts, updates } = setup();
  const binding = providerBindingForResume("fixture", "imported-native-session");
  const loaded = await adapter.loadSession({
    ...opts, providerBinding: binding, hasLocalTranscript: false,
  });
  expect(loaded.providerBinding).toEqual(binding);
  expect((await calls()).filter(call => ["session/resume", "session/load"].includes(call.method)).map(call => call.method)).toEqual(["session/load"]);
  expect(updates().filter(update => update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "agent_message_chunk")).toEqual([
    expect.objectContaining({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Replayed reasoning" } }),
    expect.objectContaining(messageChunk("Replayed history")),
  ]);
  expect(updates()).not.toContainEqual(expect.objectContaining({ sessionUpdate: "wakeup_notice" }));
});

it("replays 2,200 assistant frames in order and retains the trailing command inventory", async () => {
  const { adapter, opts, updates } = setup();
  const binding = providerBindingForResume("fixture", "large-native-session");
  const frameCount = 2200;
  await writeFile(join(cwd, "replay-plan.json"), JSON.stringify({ frameCount }));
  const loaded = await adapter.loadSession({
    ...opts, providerBinding: binding, hasLocalTranscript: false, env: { FIXTURE_REPLAY_PLAN: "1" },
  });
  expect(loaded.providerBinding).toEqual(binding);
  const replay = updates().filter(update => update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "available_commands_update");
  const messages = replay.filter(update => update.sessionUpdate === "agent_message_chunk");
  expect({ frames: messages.length, trailing: replay.at(-1)?.sessionUpdate }).toEqual({
    frames: frameCount, trailing: "available_commands_update",
  });
  expect(messages.map(message => message.content)).toEqual(
    Array.from({ length: frameCount }, (_, index) => ({ type: "text", text: `Replayed frame ${index + 1}` })),
  );
  expect(replay).toHaveLength(frameCount + 1);
  expect(replay.at(-1)).toMatchObject({ availableCommands: [{ name: "loaded", description: "Restored command" }] });
});

it("rejects an over-budget replay atomically and retries the execution after the history shrinks", async () => {
  const { adapter, opts, updates, emit } = setup();
  const binding = providerBindingForResume("fixture", "over-budget-native-session");
  const plan = join(cwd, "replay-plan.json");
  const load = {
    ...opts, providerBinding: binding, hasLocalTranscript: false, env: { FIXTURE_REPLAY_PLAN: "1" },
  };
  const paddingBytes = 1024 * 1024;
  await writeFile(plan, JSON.stringify({ frameCount: 18, paddingBytes }));
  await expect(adapter.loadSession(load)).rejects.toThrow(/replay.*(?:limit|budget)|(?:limit|budget).*replay/i);
  expect(emit.onSessionUpdate).not.toHaveBeenCalled();
  expect((await adapter.listSessions()).sessions).toEqual([]);

  await writeFile(plan, JSON.stringify({ frameCount: 15, paddingBytes }));
  expect(await adapter.loadSession(load)).toMatchObject({ executionId: opts.executionId, providerBinding: binding });
  expect(updates().filter(update => update.sessionUpdate === "agent_message_chunk")).toHaveLength(15);
  expect((await calls()).filter(call => call.method === "session/load").map(call => call.sessionId)).toEqual([
    binding.resumeId, binding.resumeId,
  ]);
});

// OpenCode stores a session with its first message. A chat that was opened, never used and closed has an ID that it doesn't know.
it.each([
  ["by its code", { FIXTURE_LOAD_ERROR: "-32002" }],
  ["by OpenCode's words", { FIXTURE_LOAD_ERROR: "-32602", FIXTURE_LOAD_GONE: "1" }],
])("marks a new session as fresh when the saved ACP resource no longer exists, %s", async (_how, env) => {
  const { adapter, opts, prompt } = setup();
  const binding = providerBindingForResume("fixture", "missing-native-session");
  const loaded = await adapter.loadSession({
    ...opts, providerBinding: binding, env: { FIXTURE_HISTORY: "load", ...env },
  });
  expect(loaded.resumedFresh).toBe(true);
  expect(loaded.providerBinding?.resumeId).toEqual(expect.any(String));
  expect(loaded.providerBinding?.resumeId).not.toBe(binding.resumeId);
  expect((await prompt("hello")).stopReason).toBe("end_turn");
  const log = await calls();
  expect(log.filter(call => ["session/load", "session/new", "session/prompt"].includes(call.method)).map(call => [call.method, call.sessionId])).toEqual([
    ["session/load", binding.resumeId], ["session/new", undefined], ["session/prompt", loaded.providerBinding?.resumeId],
  ]);
});

it.each([
  { code: "-32000", failure: { failure: { kind: "auth-required", stage: "loadSession" } } },
  { code: "-32602", failure: { code: -32602 } },
])("preserves native load failure $code without replacing the saved session", async ({ code, failure }) => {
  const { adapter, opts } = setup();
  const binding = providerBindingForResume("fixture", "saved-native-session");
  await expect(adapter.loadSession({
    ...opts, providerBinding: binding, env: { FIXTURE_HISTORY: "load", FIXTURE_LOAD_ERROR: code },
  })).rejects.toMatchObject(failure);
  expect((await calls()).filter(call => ["session/load", "session/new"].includes(call.method)).map(call => [call.method, call.sessionId])).toEqual([
    ["session/load", binding.resumeId],
  ]);
});

it("discovers another account's options in an isolated session and keeps chat inventory passive", async () => {
  const { adapter, opts, ctx, provider, emit } = setup();
  expect(acpManifestEntry(provider).id).toBe("fixture");
  expect((await adapter.listSessions()).sessions).toEqual([]);
  const { session } = await adapter.newSession(opts);
  const options = await discoverAcpSessionOptions(provider, ctx, {
    ...opts, authenticationContext: "another-account", env: { FIXTURE_CATALOG: "account-model" },
    mcpServers: [{ transport: "stdio", name: "live workspace server", command: "unused" }],
  });
  expect(options.find(option => option.category === "model")).toMatchObject({ currentValue: "account-model" });
  expect(session.configOptions?.find(option => option.category === "model")).toMatchObject({ currentValue: "small" });
  expect((await adapter.listSessions()).sessions.map(item => item.sessionId)).toEqual([opts.executionId]);
  const log = await calls();
  const starts = log.filter(call => call.method === "initialize");
  expect(starts).toHaveLength(2);
  expect(starts[0]!.pid).not.toBe(starts[1]!.pid);
  const discovery = log.filter(call => call.pid === starts[1]!.pid);
  expect(discovery.map(call => call.method)).toEqual(["initialize", "session/new", "session mcp", "permission reply", "session/close"]);
  expect(discovery.find(call => call.method === "session mcp")?.servers).toEqual([]);
  expect(discovery.find(call => call.method === "permission reply")?.outcome).toEqual({ outcome: "cancelled" });
  expect(emit.onPermissionRequest).not.toHaveBeenCalled();
  expect(emit.onSessionUpdate).not.toHaveBeenCalled();
});

it("captures one credential across launch and environment projection and returns public model metadata", async () => {
  const original = {
    method: "apiKey", accountId: "original-fixture-account", revision: "00000000-0000-4000-8000-000000000001",
    keys: { catalog: "first fixture connection" },
  };
  const rotated = {
    method: "apiKey", accountId: "rotated-fixture-account", revision: "00000000-0000-4000-8000-000000000002",
    keys: { catalog: "second fixture connection" },
  };
  const inherited = "inherited fixture connection";
  expect(seedProviderCredentials({ ...emptyCredentials, acp: { fixture: original } })).toBe(true);
  const launch = vi.fn<AcpProviderDescriptor["launch"]>(async (input, credential) => {
    if (credential?.revision === original.revision) {
      expect(seedProviderCredentials({ ...emptyCredentials, acp: { fixture: rotated } })).toBe(true);
    }
    return { args: [fixture], cwd: input.cwd, env: { FIXTURE_AUDIT: "1", ...input.env } };
  });
  const projectEnvironment = vi.fn<NonNullable<AcpProviderDescriptor["projectEnvironment"]>>((env, credential) => ({
    ...env, FIXTURE_CATALOG_KEY: credential?.keys.catalog ?? "",
  }));
  const { adapter, opts } = setup({ launch, projectEnvironment });
  const input = { ...opts, env: { FIXTURE_CATALOG_KEY: inherited } };
  const chat = await adapter.newSession(input);
  expect(chat.session.configOptions?.find(option => option.category === "model")?.currentValue).toBe("first-account-model");
  expect(launch.mock.calls[0]?.[1]?.revision).toBe(original.revision);
  expect(projectEnvironment.mock.calls[0]?.[1]?.revision).toBe(original.revision);
  expect(projectEnvironment.mock.calls[0]?.[0].FIXTURE_CATALOG_KEY).toBe(inherited);

  const models = await adapter.discoverProviderModels(input);
  expect(models.map(model => model.value)).toEqual(["second-account-model", "large"]);
  const visible = JSON.stringify({ chat, models });
  for (const privateValue of [original.keys.catalog, rotated.keys.catalog, inherited, original.accountId, rotated.accountId, original.revision, rotated.revision]) {
    expect(visible.includes(privateValue)).toBe(false);
  }
});

it("preserves a legacy key and a healthy ACP sibling when another private ACP entry is malformed", () => {
  const valid = { method: "cli", revision: "00000000-0000-4000-8000-000000000001", keys: {} };
  const legacy = "legacy fixture value";
  expect(seedProviderCredentials({
    ...emptyCredentials, claude: { apiKey: legacy }, acp: { fixture: valid, "fixture-unavailable": { method: "cli" } },
  })).toBe(true);
  expect(providerCredential("claude", "api-key")).toEqual({ apiKey: legacy });
  expect(acpCredentialSnapshot("fixture")).toEqual(valid);
  expect(acpCredentialUnavailable("fixture")).toBe(false);
  expect(acpCredentialSnapshot("fixture-unavailable")).toBeNull();
  expect(acpCredentialUnavailable("fixture-unavailable")).toBe(true);
});

it("blocks custom model discovery when the saved ACP connection is unreadable", async () => {
  expect(seedProviderCredentials({ ...emptyCredentials, acpUnavailable: ["fixture"] })).toBe(true);
  const discoverModels = vi.fn(async () => [{ value: "anonymous", label: "Anonymous" }]);
  const { adapter, opts } = setup({ credentialOptional: true, discoverModels });
  await expect(adapter.discoverProviderModels(opts)).rejects.toThrow(/re-enter the saved connection/i);
  expect(discoverModels).not.toHaveBeenCalled();
});

it("lists each model's own reasoning levels when the provider names its effort option", async () => {
  const { adapter, opts } = setup({ effortConfigId: "thinking" });
  const models = await adapter.discoverProviderModels({ ...opts, env: { FIXTURE_MODEL_EFFORTS: "1" } });
  expect(models.map(model => [model.value, model.effortLevels])).toEqual([
    [expect.any(String), ["low", "high"]],
    ["large", ["low", "medium", "high"]],
  ]);
});

it("starts a chat on its effort and follows a changed effort through the provider's effort option", async () => {
  const { adapter, opts } = setup({ effortConfigId: "thinking" });
  const { session } = await adapter.newSession({ ...opts, env: { ZEROS_THINKING_EFFORT: "high" } });
  const effort = (options: typeof session.configOptions | undefined) => options?.find(option => option.id === "thinking")?.currentValue;
  expect(effort(session.configOptions)).toBe("high");
  const config = resolveAgentCapabilityPorts(adapter).runtimeConfiguration;
  await config?.updateConfig?.({ sessionId: session.sessionId, env: { ZEROS_THINKING_EFFORT: "low" } });
  const after = await config?.setConfigOption?.({ sessionId: session.sessionId, configId: "citations", value: true });
  expect(effort(after?.configOptions)).toBe("low");
  await config?.updateConfig?.({ sessionId: session.sessionId, env: { ZEROS_THINKING_EFFORT: "ultracode" } });
  const kept = await config?.setConfigOption?.({ sessionId: session.sessionId, configId: "citations", value: false });
  expect(effort(kept?.configOptions)).toBe("low");
});

it("fences custom model discovery before launch and after a connection change", async () => {
  let connection = "initial-revision";
  const models = [{ value: "fixture-model", label: "Fixture model" }];
  const discoverModels = vi.fn(async () => {
    connection = "updated-revision";
    return models;
  });
  const { adapter, opts } = setup({ discoverModels }, () => connection);
  const stale = { ...opts, authenticationContext: connection };
  await expect(adapter.discoverProviderModels(stale)).rejects.toThrow(/connection changed/i);
  expect(discoverModels).toHaveBeenCalledTimes(1);
  await expect(adapter.discoverProviderModels(stale)).rejects.toThrow(/connection changed/i);
  expect(discoverModels).toHaveBeenCalledTimes(1);
  await expect(adapter.discoverProviderModels({ ...opts, authenticationContext: connection })).resolves.toEqual(models);
});

it("forks an advertised native session into a distinct durable binding without creating a chat", async () => {
  const { adapter, opts, prompt } = setup();
  const launch = { ...opts, env: { FIXTURE_FORK: "fresh" } };
  const { session } = await adapter.newSession(launch);
  const fork = resolveAgentCapabilityPorts(adapter).conversation?.forkProviderBinding;
  expect(fork).toBeTypeOf("function");
  const { providerBinding } = await fork!({ ...launch, providerBinding: session.providerBinding });
  expect(providerBinding).toMatchObject({ providerId: "fixture", resumeId: expect.any(String) });
  expect(providerBinding.resumeId).not.toBe(session.providerBinding.resumeId);
  expect((await adapter.listSessions()).sessions.map(item => item.sessionId)).toEqual([opts.executionId]);
  expect((await prompt("hello")).stopReason).toBe("end_turn");
  const log = await calls();
  expect(log.filter(call => call.method === "session/fork").map(call => call.sessionId)).toEqual([session.providerBinding.resumeId]);
  expect(log.find(call => call.method === "session/prompt")?.sessionId).toBe(session.providerBinding.resumeId);
});

it.each([undefined, "echo"])("fails a native fork that cannot return a fresh binding (%s)", async forkMode => {
  const { adapter, opts } = setup();
  const launch = { ...opts, env: forkMode ? { FIXTURE_FORK: forkMode } : undefined };
  const { session } = await adapter.newSession(launch);
  const fork = resolveAgentCapabilityPorts(adapter).conversation?.forkProviderBinding;
  if (!fork && !forkMode) return;
  expect(fork).toBeTypeOf("function");
  await expect(fork!({ ...launch, providerBinding: session.providerBinding })).rejects.toThrow();
  expect((await calls()).filter(call => call.method === "session/fork")).toHaveLength(forkMode ? 1 : 0);
});

it("negotiates supported MCP transports and passes only designated values to each registration", async () => {
  const { adapter, opts } = setup();
  await adapter.newSession({
    ...opts,
    env: { ONLY_LOCAL: "fixture-value", HEADER_REF: "fixture-value", PRIVATE: "fixture-value" },
    mcpServers: [
      { transport: "stdio", command: "unused", name: "stdio", envFromEnv: { OWN: "ONLY_LOCAL" } },
      { transport: "http", url: "https://example.invalid/lookup", name: "https", headersFromEnv: { Authorization: "HEADER_REF" } },
      { transport: "sse", url: "https://example.invalid/listen", name: "sse" },
    ],
  });
  expect((await calls()).find(call => call.method === "session mcp")?.servers).toEqual([
    { name: "stdio", envNames: ["OWN"] }, { name: "https", headerNames: ["Authorization"], url: "https://example.invalid/lookup" },
  ]);
});

it("points an RE2 provider at the gateway's RE2 tool schemas and leaves other servers alone", async () => {
  const servers = [
    { transport: "http", url: "http://127.0.0.1:4100/mcp", name: "zeros-gateway", headersFromEnv: { Authorization: "HEADER_REF" } },
    { transport: "http", url: "https://example.invalid/mcp", name: "https" },
  ] as const;
  for (const mcpSchemaDialect of ["re2", undefined] as const) {
    const { adapter, opts } = setup({ mcpSchemaDialect });
    await adapter.newSession({ ...opts, executionId: `owner-${mcpSchemaDialect}`, env: { HEADER_REF: "fixture-value" }, mcpServers: [...servers] });
    expect((await calls()).filter(call => call.method === "session mcp").at(-1)?.servers).toEqual([
      { name: "zeros-gateway", headerNames: ["Authorization"], url: mcpSchemaDialect ? "http://127.0.0.1:4100/mcp?schema=re2" : "http://127.0.0.1:4100/mcp" },
      { name: "https", headerNames: [], url: "https://example.invalid/mcp" },
    ]);
    await adapter.dispose();
  }
});

it.each(["child gate", "forwarded gate"])("answers %s with the exact provider option through its owning execution", async command => {
  const { adapter, opts, prompt, emit } = setup();
  await adapter.newSession(opts);
  const pending = prompt(command);
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, permissionId, request] = emit.onPermissionRequest.mock.calls[0]!;
  expect(request).toMatchObject({
    sessionId: opts.executionId, toolCall: { parentToolId: "delegate" },
    useOptionNames: true, allowLocalPolicies: false, nativeRequestId: "gate-1",
  });
  expect(request.options.map(option => option.optionId)).toEqual(["deny-forever-81", "remember-27", "this-edit"]);
  const choose = (optionId: string) => adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "selected", optionId } },
  });
  expect(choose("unknown")).toBe(false);
  expect(choose("remember-27")).toBe(true);
  expect((await pending).stopReason).toBe("end_turn");
  expect(choose("this-edit")).toBe(false);
  expect(emit.onPermissionSettled).toHaveBeenCalledTimes(1);
  expect((await calls()).filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([
    { outcome: "selected", optionId: "remember-27" },
  ]);
});

it("asks and bypasses independently of the native build mode", async () => {
  const { adapter, opts, prompt, emit } = setup();
  const { session } = await adapter.newSession(opts);
  expect(session.configOptions?.find(option => option.id === "workflow")?.currentValue).toBe("build");
  const manual = prompt("gate");
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, permissionId, request] = emit.onPermissionRequest.mock.calls[0]!;
  expect(request).toMatchObject({ useOptionNames: true, allowLocalPolicies: false });
  expect(request.autoResolution).toBeUndefined();
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "selected", optionId: "deny-forever-81" } },
  })).toBe(true);
  await manual;

  const { configOptions } = await adapter.capabilityPorts.runtimeConfiguration.setConfigOption({
    sessionId: opts.executionId, configId: permissionPosture, value: "bypass",
  });
  expect(configOptions.find(option => option.id === "workflow")?.currentValue).toBe("build");
  expect(configOptions.find(option => option.id === permissionPosture)?.currentValue).toBe("bypass");
  expect((await prompt("gate")).stopReason).toBe("end_turn");
  const log = await calls();
  expect(log.filter(call => call.method === "configured" && call.configId === "workflow")).toEqual([]);
  expect(log.filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([
    { outcome: "selected", optionId: "deny-forever-81" },
    { outcome: "selected", optionId: "this-edit" },
  ]);
  expect(emit.onPermissionRequest.mock.calls.filter(([, , req]) => !req.autoResolution)).toHaveLength(1);
});

it("asks in a turn that has to, and for what its subagent still does after the session went back", async () => {
  const { adapter, opts, prompt, control, emit } = setup();
  await adapter.newSession(opts);
  const sessionId = opts.executionId, { eachStep, runtimeConfiguration, interaction } = adapter.capabilityPorts;
  const posture = (value: string) => runtimeConfiguration.setConfigOption({ sessionId, configId: permissionPosture, value });
  eachStep.begin({ sessionId });
  expect((await prompt("child", { turnId: "asks" })).stopReason).toBe("end_turn");
  eachStep.end({ sessionId });
  await posture("bypass");
  await control("late-gate");
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, permissionId, request] = emit.onPermissionRequest.mock.calls[0]!;
  expect(request.autoResolution).toBeUndefined();
  interaction.respondToPermission({ permissionId, response: { outcome: { outcome: "cancelled" } } });
  expect((await prompt("gate", { turnId: "free" })).stopReason).toBe("end_turn");
  expect(emit.onPermissionRequest.mock.calls.filter(([, , req]) => !req.autoResolution)).toHaveLength(1);
});

it("asks in bypass posture when the provider offers only a persistent allow", async () => {
  const { adapter, opts, prompt, emit } = setup();
  await adapter.newSession(opts);
  await adapter.capabilityPorts.runtimeConfiguration.setConfigOption({
    sessionId: opts.executionId, configId: permissionPosture, value: "bypass",
  });
  const pending = prompt("persistent gate");
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, permissionId, request] = emit.onPermissionRequest.mock.calls[0]!;
  expect(request.autoResolution).toBeUndefined();
  expect(request.options.map(option => option.kind)).toEqual(["reject_always", "allow_always"]);
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "cancelled" } },
  })).toBe(true);
  expect((await pending).stopReason).toBe("cancelled");
  expect((await calls()).filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([{ outcome: "cancelled" }]);
});

it.each(["gate", "forwarded gate"])("interrupts a pending %s and can run a new prompt on the same native process", async command => {
  const { adapter, opts, prompt, emit } = setup();
  await adapter.newSession(opts);
  const pending = prompt(command);
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const permissionId = emit.onPermissionRequest.mock.calls[0]![1];
  await adapter.cancel({ sessionId: opts.executionId });
  expect((await pending).stopReason).toBe("cancelled");
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "selected", optionId: "this-edit" } },
  })).toBe(false);
  expect((await prompt("hello")).stopReason).toBe("end_turn");
  const log = await calls();
  expect(log.filter(call => call.method === "session/cancel")).toHaveLength(1);
  expect(log.filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([{ outcome: "cancelled" }]);
  expect(emit.onPermissionSettled).toHaveBeenCalledTimes(1);
  expect(new Set(log.map(call => call.pid)).size).toBe(1);
});

it("clears a permission resolver and rejects the active prompt on disconnect", async () => {
  const { adapter, opts, prompt, control, emit } = setup();
  await adapter.newSession(opts);
  const outcome = expect(prompt("gate")).rejects.toThrow();
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  await control("disconnect");
  await outcome;
  await vi.waitFor(() => expect(emit.onPermissionSettled).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(emit.onAgentExit).toHaveBeenCalledWith("fixture", 0, null, opts.executionId));
});

it("retires an idle child permission when the process closes stdout", async () => {
  const { adapter, opts, prompt, control, emit } = setup();
  await adapter.newSession(opts);
  expect((await prompt("child")).stopReason).toBe("end_turn");
  await control("late-gate");
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, permissionId, request] = emit.onPermissionRequest.mock.calls[0]!;
  expect(request.toolCall.parentToolId).toBe("delegate");
  await control("close-stdout");
  await vi.waitFor(async () => expect((await calls()).map(call => call.method)).toContain("stdout closed"));
  await vi.waitFor(() => expect(emit.onPermissionSettled).toHaveBeenCalledWith("fixture", permissionId, opts.executionId));
  expect(emit.onPermissionSettled).toHaveBeenCalledTimes(1);
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "selected", optionId: "this-edit" } },
  })).toBe(false);
});

it("settles a pending request once when the native prompt ends first", async () => {
  const { adapter, opts, prompt, control, emit } = setup();
  await adapter.newSession(opts);
  const pending = prompt("gate");
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  await control("release");
  expect((await pending).stopReason).toBe("end_turn");
  await vi.waitFor(async () => expect((await calls()).filter(call => call.method === "permission reply").map(call => call.outcome))
    .toEqual([{ outcome: "cancelled" }]));
  expect(emit.onPermissionSettled).toHaveBeenCalledTimes(1);
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId: emit.onPermissionRequest.mock.calls[0]![1], response: { outcome: { outcome: "selected", optionId: "this-edit" } },
  })).toBe(false);
});

it("declines permissions from an unbound native session even in bypass posture", async () => {
  const { adapter, opts, prompt, emit } = setup();
  await adapter.newSession(opts);
  await adapter.capabilityPorts.runtimeConfiguration.setConfigOption({
    sessionId: opts.executionId, configId: permissionPosture, value: "bypass",
  });
  expect((await prompt("unknown gate")).stopReason).toBe("cancelled");
  expect((await calls()).find(call => call.method === "permission reply")?.outcome).toEqual({ outcome: "cancelled" });
  expect(emit.onPermissionRequest).not.toHaveBeenCalled();
});

it("settles only the selected chat when two native processes reuse a JSON-RPC request ID", async () => {
  const { adapter, opts, prompt, emit } = setup();
  await adapter.newSession(opts);
  await adapter.newSession({ ...opts, executionId: "owner-b" });
  const first = prompt("gate");
  const second = adapter.prompt({ sessionId: "owner-b", prompt: [{ type: "text", text: "gate" }] });
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(2));
  const requests = emit.onPermissionRequest.mock.calls;
  expect(requests.map(([, , req]) => req.nativeRequestId)).toEqual(["gate-1", "gate-1"]);
  const firstId = requests.find(([, , req]) => req.sessionId === opts.executionId)![1];
  const secondId = requests.find(([, , req]) => req.sessionId === "owner-b")![1];
  expect(firstId).not.toBe(secondId);
  await adapter.cancel({ sessionId: opts.executionId });
  expect((await first).stopReason).toBe("cancelled");
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId: secondId, response: { outcome: { outcome: "selected", optionId: "remember-27" } },
  })).toBe(true);
  expect((await second).stopReason).toBe("end_turn");
  expect(emit.onPermissionSettled).toHaveBeenCalledTimes(2);
});

it("asks again when the provider reuses a settled request ID for a different tool", async () => {
  const { adapter, opts, prompt, emit } = setup();
  await adapter.newSession(opts);
  const first = prompt("gate", { turnId: "first-turn" });
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, firstId, firstRequest] = emit.onPermissionRequest.mock.calls[0]!;
  const { respondToPermission } = adapter.capabilityPorts.interaction;
  expect(respondToPermission({ permissionId: firstId, response: { outcome: { outcome: "selected", optionId: "this-edit" } } })).toBe(true);
  await first;

  const askedAgain = new Promise(resolve => emit.onPermissionRequest.mockImplementationOnce(() => resolve("asked")));
  const second = prompt("reused gate", { turnId: "second-turn" });
  expect(await Promise.race([askedAgain, second.then(() => "completed")])).toBe("asked");
  const [, secondId, secondRequest] = emit.onPermissionRequest.mock.calls[1]!;
  expect(secondId).not.toBe(firstId);
  expect(secondRequest).toMatchObject({ nativeRequestId: firstRequest.nativeRequestId, toolCall: { toolCallId: "second-edit" } });
  const cancel = { outcome: { outcome: "cancelled" } } as const;
  expect(respondToPermission({ permissionId: firstId, response: cancel })).toBe(false);
  expect(respondToPermission({ permissionId: secondId, response: cancel })).toBe(true);
  expect((await second).stopReason).toBe("cancelled");
  expect(emit.onPermissionSettled).toHaveBeenCalledTimes(2);
  expect((await calls()).filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([
    { outcome: "selected", optionId: "this-edit" }, { outcome: "cancelled" },
  ]);
});

it("creates one card and sends one reply for duplicate in-flight permission frames", async () => {
  const { adapter, opts, prompt, emit, updates } = setup();
  await adapter.newSession(opts);
  const pending = prompt("duplicate gate");
  await vi.waitFor(() => expect(updates()).toContainEqual(expect.objectContaining(messageChunk("Permission frames sent"))));
  expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1);
  const [, permissionId] = emit.onPermissionRequest.mock.calls[0]!;
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "selected", optionId: "this-edit" } },
  })).toBe(true);
  await pending;
  await prompt("empty");
  expect(emit.onPermissionSettled).toHaveBeenCalledTimes(1);
  expect((await calls()).filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([
    { outcome: "selected", optionId: "this-edit" },
  ]);
});

it("routes early forwarded gates to two confirmed children and cancels the unanswered gate on Stop", async () => {
  const { adapter, opts, prompt, emit, updates } = setup({ permissionChild });
  await adapter.newSession(opts);
  const pending = prompt("two hinted gates");
  void pending.catch(() => {});
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(2));
  const requests = emit.onPermissionRequest.mock.calls;
  expect(requests.map(([, , request]) => request.executionId)).toEqual([opts.executionId, opts.executionId]);
  expect(requests.map(([, , request]) => request.toolCall.parentToolId)).toEqual(["delegate", "delegate-two"]);
  const [, firstId, firstRequest] = requests[0]!;
  const [, secondId, secondRequest] = requests[1]!;
  expect(firstId).not.toBe(secondId);
  expect(firstRequest.toolCall.toolCallId).not.toBe(secondRequest.toolCall.toolCallId);
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId: firstId, response: { outcome: { outcome: "selected", optionId: "this-edit" } },
  })).toBe(true);
  await vi.waitFor(() => expect(updates()).toContainEqual(expect.objectContaining({
    sessionUpdate: "tool_call", toolCallId: firstRequest.toolCall.toolCallId, parentToolId: "delegate", title: "Child edit",
  })));
  expect(emit.onPermissionSettled.mock.calls.map(([, id]) => id)).toEqual([firstId]);
  await adapter.cancel({ sessionId: opts.executionId });
  expect((await pending).stopReason).toBe("cancelled");
  await prompt("empty");
  expect(emit.onPermissionSettled.mock.calls.map(([, id]) => id)).toEqual([firstId, secondId]);
  expect((await calls()).filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([
    { outcome: "selected", optionId: "this-edit" }, { outcome: "cancelled" },
  ]);
});

it("asks without attaching an unknown forwarded child hint even in bypass posture", async () => {
  const { adapter, opts, prompt, emit } = setup({ permissionChild });
  await adapter.newSession(opts);
  await adapter.capabilityPorts.runtimeConfiguration.setConfigOption({
    sessionId: opts.executionId, configId: permissionPosture, value: "bypass",
  });
  const pending = prompt("unbound hinted gate");
  await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
  const [, permissionId, request] = emit.onPermissionRequest.mock.calls[0]!;
  expect(request.executionId).toBe(opts.executionId);
  expect(request.toolCall.parentToolId).toBeUndefined();
  expect(request.autoResolution).toBeUndefined();
  expect(adapter.capabilityPorts.interaction.respondToPermission({
    permissionId, response: { outcome: { outcome: "cancelled" } },
  })).toBe(true);
  expect((await pending).stopReason).toBe("cancelled");
  expect((await calls()).filter(call => call.method === "permission reply").map(call => call.outcome)).toEqual([{ outcome: "cancelled" }]);
});

it("retains the Agent row when the provider cannot identify the delegated session", async () => {
  const { adapter, opts, prompt, updates } = setup({ onSessionUpdate(update) {
    if (update.title === "invoke_subagent") update.kind = "subagent";
  } });
  await adapter.newSession(opts);
  await prompt("agent without child id");
  const row = updates().find(event => event.sessionUpdate === "tool_call" && event.toolCallId === "launch");
  expect(row).toMatchObject({ kind: "subagent", status: "completed" });
  expect(row).not.toHaveProperty("childSessionId");
});

it("binds sparse task completions using the original native tool identity", async () => {
  const { adapter, opts, prompt, events, updates } = setup({ onSessionUpdate: bindTask });
  await adapter.newSession(opts);
  await prompt("sparse child");
  const rows = events().reduce<AgentMessage[]>(applyUpdate, []).filter(message => message.kind === "tool");
  expect(rows.find(row => row.toolCallId === "delegate")).toMatchObject({
    status: "completed", toolKind: "subagent", childSessionId: "fixture-child",
  });
  expect(rows.find(row => row.toolCallId === "lookup")).not.toHaveProperty("childSessionId");
  expect(updates()).toContainEqual(expect.objectContaining({ ...messageChunk("Child after sparse completion"), parentToolId: "delegate" }));
  expect(updates()).not.toContainEqual(expect.objectContaining(messageChunk("Unverified child output")));
});

it("binds a nested child to the invoking tool when the root used the same native ID", async () => {
  const { adapter, opts, prompt, events, updates } = setup({ onSessionUpdate: bindTask });
  await adapter.newSession(opts);
  await prompt("nested child", { turnId: "nested-turn" });
  const rows = events().reduce<AgentMessage[]>(applyUpdate, []).filter(message => message.kind === "tool");
  const root = rows.find(row => row.title === "Root read");
  const nested = rows.find(row => row.title === "Collect with task");
  expect(root).toMatchObject({ toolKind: "read" });
  expect(root).not.toHaveProperty("childSessionId");
  expect(nested).toMatchObject({ parentToolId: "delegate", toolKind: "subagent", childSessionId: "fixture-grandchild" });
  expect(nested?.toolCallId).not.toBe(root?.toolCallId);
  expect(updates()).toContainEqual(expect.objectContaining({ ...messageChunk("Grandchild report"), parentToolId: nested?.toolCallId }));
});

it("keeps child titles, commands, modes, options and usage out of the parent chat", async () => {
  const { adapter, opts, prompt, updates } = setup();
  await adapter.newSession(opts);
  await prompt("child state");
  expect(updates().map(update => update.sessionUpdate)).toEqual(["tool_call", "tool_call_update"]);
});

it("keeps separate rows for tools with equal session-local IDs and updates the right child", async () => {
  const { adapter, opts, prompt, updates } = setup();
  await adapter.newSession(opts);
  await prompt("tool ID collision");
  const rows = updates().filter(update => update.sessionUpdate === "tool_call");
  const parent = rows.find(row => row.title === "Parent read");
  const child = rows.find(row => row.title === "Nested read");
  expect(parent).toBeDefined();
  expect(child).toMatchObject({ parentToolId: "delegate" });
  expect(child?.toolCallId).not.toBe(parent?.toolCallId);
  expect(updates()).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call_update", toolCallId: child?.toolCallId, status: "completed" }));
});

it("keeps child activity on its spawning turn through parent idleness and a later prompt", async () => {
  const { adapter, opts, prompt, events, updates, control } = setup({ clientMetadata: extensionMetadata });
  await adapter.newSession(opts);
  await prompt("foreign", { turnId: "previous-turn" });
  await prompt("child", { turnId: "spawning-turn" });
  expect(updates()).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call_update", toolCallId: "delegate", childSessionId: "fixture-child" }));
  expect(updates()).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call", parentToolId: "delegate", title: "Child read" }));
  expect(updates()).not.toContainEqual(expect.objectContaining(messageChunk("WRONG SESSION")));

  const beforeWake = events().length;
  await control("wake");
  await vi.waitFor(() => expect(events().slice(beforeWake)).toContainEqual(expect.objectContaining({
    executionId: opts.executionId, turnId: "spawning-turn",
    update: expect.objectContaining({ ...messageChunk("Late child result"), parentToolId: "delegate" }),
  })));
  expect(events()[beforeWake]).toMatchObject({
    turnId: "spawning-turn", update: { sessionUpdate: "wakeup_notice", source: "provider_activity" },
  });
  expect(updates().filter(update => update.sessionUpdate === "wakeup_notice")).toHaveLength(1);

  const onNativeOutput = vi.fn();
  const followUp = adapter.prompt({
    sessionId: opts.executionId, turnId: "next-turn", prompt: [{ type: "text", text: "hold" }], onNativeOutput,
  });
  void followUp.catch(() => {});
  await vi.waitFor(() => expect(updates()).toContainEqual(expect.objectContaining(messageChunk("Started"))));
  const nativeOutputs = onNativeOutput.mock.calls.length;
  await control("parent-wake");
  await vi.waitFor(() => expect(updates()).toContainEqual(expect.objectContaining({ sessionUpdate: "usage_update", used: 48 })));
  const ambiguous = events().find(({ update }) => update.sessionUpdate === "agent_message_chunk" &&
    update.content.type === "text" && update.content.text === "Late parent result");
  expect(ambiguous).toBeDefined();
  expect(ambiguous?.turnId).toBeUndefined();
  await control("finish");
  await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({
    executionId: opts.executionId, turnId: "spawning-turn",
    update: expect.objectContaining({ ...messageChunk("Finished child report"), parentToolId: "delegate" }),
  })));
  expect(onNativeOutput).toHaveBeenCalledTimes(nativeOutputs);
  await control("release");
  expect((await followUp).stopReason).toBe("end_turn");
});

it("wakes once and attributes untagged parent output and context usage after end_turn", async () => {
  const { adapter, opts, prompt, events, control } = setup();
  await adapter.newSession(opts);
  await prompt("hello", { turnId: "finished-turn" });
  const beforeWake = events().length;
  await control("parent-wake");
  await vi.waitFor(() => expect(events().slice(beforeWake)).toContainEqual(expect.objectContaining({
    turnId: "finished-turn", update: expect.objectContaining({ sessionUpdate: "usage_update", used: 48, size: 128 }),
  })));
  const late = events().slice(beforeWake);
  expect(late[0]).toMatchObject({
    executionId: opts.executionId, turnId: "finished-turn", update: { sessionUpdate: "wakeup_notice", source: "provider_activity" },
  });
  expect(late).toContainEqual(expect.objectContaining({
    turnId: "finished-turn", update: expect.objectContaining(messageChunk("Late parent result")),
  }));
  expect(late.filter(event => event.update.sessionUpdate === "wakeup_notice")).toHaveLength(1);
});

it("holds early extension output until bound, retaining the process until the child finishes", async () => {
  const { adapter, opts, prompt, emit, events, updates, control } = setup({ clientMetadata: extensionMetadata });
  await adapter.newSession(opts);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  await prompt("buffered child", { turnId: "buffered-turn" });
  expect((await calls()).find(call => call.method === "initialize")?.clientCapabilities).toEqual({ _meta: extensionMetadata });
  const early = events().filter(({ update }) => update.sessionUpdate === "agent_message_chunk");
  expect(early).toEqual([expect.objectContaining({
    turnId: "buffered-turn", update: expect.objectContaining({ ...messageChunk("Early child result"), parentToolId: "delegate" }),
  })]);
  vi.advanceTimersByTime(31 * 60_000);
  expect((await calls()).filter(call => call.method === "session/close")).toEqual([]);
  const reported = new Promise<void>(resolve => {
    emit.onSessionUpdate.mockImplementation((_, { update }) => {
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text === "Finished child report") resolve();
    });
  });
  await control("finish");
  await reported;
  expect(updates()).toContainEqual(expect.objectContaining({
    sessionUpdate: "agent_message_chunk", parentToolId: "delegate", content: { type: "text", text: "Finished child report" },
  }));
  advanceDeadlineAndRestoreTimers(30 * 60_000);
  await vi.waitFor(async () => expect((await calls()).filter(call => call.method === "session/close")).toHaveLength(1));
});

it("does not retain an already completed child when its native binding arrives later", async () => {
  const { adapter, opts, prompt, events } = setup({ clientMetadata: extensionMetadata });
  await adapter.newSession(opts);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  await prompt("finished before binding", { turnId: "completed-child-turn" });
  expect(events()).toContainEqual(expect.objectContaining({
    turnId: "completed-child-turn", update: expect.objectContaining({ ...messageChunk("Early child result"), parentToolId: "delegate" }),
  }));
  advanceDeadlineAndRestoreTimers(30 * 60_000);
  await vi.waitFor(async () => expect((await calls()).filter(call => call.method === "session/close")).toHaveLength(1));
});

it.each(["queue", "steer"] as const)("honors %s follow-up policy while a prompt is active", async followUp => {
  const { adapter, opts, prompt, updates, control } = setup({ followUp });
  const { initialize } = await adapter.newSession(opts);
  expect(initialize.agentCapabilities?.steering).toBe(followUp === "steer");
  const inflight = prompt("hold");
  await vi.waitFor(() => expect(updates()).toContainEqual(expect.objectContaining({ content: { type: "text", text: "Started" } })));
  const receipt = await adapter.capabilityPorts.turnControl.steer({ sessionId: opts.executionId, prompt: [{ type: "text", text: "follow-up" }] });
  expect(receipt).toBe(followUp === "steer" ? "delivered" : "queued");
  if (followUp === "queue") await control("release");
  await inflight;
  const nativePrompts = (await calls()).filter(call => call.method === "session/prompt");
  expect(nativePrompts.map(call => call.command)).toEqual(followUp === "steer" ? ["hold", "follow-up"] : ["hold"]);
});

it("keeps a steered turn open when the provider settles it and continues under the follow-up request", async () => {
  const { adapter, opts, prompt, events, control } = setup({ followUp: "steer" });
  await adapter.newSession(opts);
  let settled: string | undefined;
  const inflight = prompt("hold", { turnId: "steered-turn" }).then(result => (settled = result.stopReason));
  await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ update: messageChunk("Started") })));
  let receipt: string | undefined;
  const steering = adapter.capabilityPorts.turnControl.steer({
    sessionId: opts.executionId, prompt: [{ type: "text", text: "superseding follow-up" }],
  }).then(outcome => (receipt = outcome));
  await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ update: messageChunk("Continued original") })));
  await vi.waitFor(() => expect(receipt).toBe("delivered"));

  expect(settled).toBeUndefined();
  expect(events().find(event => event.update.sessionUpdate === "wakeup_notice")).toBeUndefined();
  expect(events().find(event => event.update.sessionUpdate === "agent_message_chunk" &&
    (event.update.content as { text?: string }).text === "Continued original")?.turnId).toBe("steered-turn");

  await control("release");
  await inflight;
  await steering;
  expect(settled).toBe("end_turn");
  expect(events().find(event => event.update.sessionUpdate === "wakeup_notice")).toBeUndefined();
});

it("keeps a settled reply and warns when the provider refuses a superseding follow-up", async () => {
  const { adapter, opts, prompt, events } = setup({ followUp: "steer" });
  await adapter.newSession(opts);
  const inflight = prompt("hold", { turnId: "refused-turn" });
  await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ update: messageChunk("Started") })));
  const receipt = adapter.capabilityPorts.turnControl.steer({
    sessionId: opts.executionId, prompt: [{ type: "text", text: "superseding rejected follow-up" }],
  }).then(outcome => outcome, () => "threw");

  await expect(inflight).resolves.toMatchObject({ stopReason: "end_turn" });
  expect(["delivered", "threw"]).toContain(await receipt);
  expect(events()).toContainEqual(expect.objectContaining({
    turnId: "refused-turn", update: expect.objectContaining({ sessionUpdate: "error_notice", severity: "warning" }),
  }));
});

it("does not acknowledge a steer when the request it replaces fails", async () => {
  const { adapter, opts, prompt, events, control } = setup({ followUp: "steer" });
  await adapter.newSession(opts);
  const inflight = prompt("hold").then(() => "settled", () => "failed");
  await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ update: messageChunk("Started") })));
  const receipt = adapter.capabilityPorts.turnControl.steer({
    sessionId: opts.executionId, prompt: [{ type: "text", text: "superseding failure" }],
  }).then(outcome => outcome, () => "threw");

  expect(await inflight).toBe("failed");
  await control("release");
  expect(await receipt).not.toBe("delivered");
});

it("acknowledges a second steer only with evidence from the provider", async () => {
  const { adapter, opts, prompt, events, control } = setup({ followUp: "steer" });
  await adapter.newSession(opts);
  const inflight = prompt("hold");
  await vi.waitFor(() => expect(events()).toContainEqual(expect.objectContaining({ update: messageChunk("Started") })));
  const steer = (text: string) => adapter.capabilityPorts.turnControl.steer({ sessionId: opts.executionId, prompt: [{ type: "text", text }] });
  expect(await steer("superseding follow-up")).toBe("delivered");
  let second: string | undefined;
  const pending = steer("silent follow-up").then(outcome => (second = outcome));
  await vi.waitFor(async () => expect((await calls()).filter(call => call.command === "silent follow-up")).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(second).toBeUndefined();

  await control("release");
  await pending;
  expect(second).toBe("delivered");
  await inflight;
});

it.each([
  [400, "Invalid model name.", "protocol-error"],
  [402, "Insufficient balance. Add credits to continue.", "rate-limited"],
  [404, "Model not found: qwen3-coder.", "protocol-error"],
  [429, "Too many requests. Try again in a minute.", "rate-limited"],
] as const)("passes the provider reason for HTTP %i to the failed turn", async (status, message, kind) => {
  const { adapter, opts, prompt } = setup({ id: "opencode" });
  const error = { code: -32603, message: "Internal error: " + message, data: { status } };
  await adapter.newSession({ ...opts, env: { FIXTURE_PROMPT_ERROR: JSON.stringify(error) } });
  await expect(prompt("hello")).rejects.toMatchObject({ message, failure: { kind, message, stage: "prompt" } });
});

it.each(["opencode", "antigravity"])("cleans %s errors before history or diagnostics can retain them", async id => {
  const { adapter, opts, prompt } = setup({ id });
  const detail = "Quota reached.\nTry tomorrow.\n" + "details ".repeat(80);
  const error = { code: -32603, message: "Internal error", data: { code: "quota", message: detail } };
  await adapter.newSession({ ...opts, env: { FIXTURE_PROMPT_ERROR: JSON.stringify(error) } });
  await expect(prompt("hello")).rejects.toMatchObject({
    failure: { agentId: id, kind: "rate-limited", message: "Quota reached. Try tomorrow." },
  });
});

it.each(["new", "load"])("keeps only the safe reason when session/%s fails", async method => {
  const { adapter, opts } = setup({ id: "antigravity" });
  const detail = "Model not found: qwen3-coder.\n" +
    "api_key=fixture-key https://user:fixture-pass@example.test/login?code=fixture-code " +
    "/Users/fixture-person/repo/data.json C:\\Users\\fixture-name\\settings.yaml";
  const error = { code: -32603, message: "Internal error: " + JSON.stringify({ error: { message: detail } }) };
  const env = { FIXTURE_HISTORY: "load", FIXTURE_OPEN_ERROR: JSON.stringify(error) };
  const result = method === "new" ? adapter.newSession({ ...opts, env }) :
    adapter.loadSession({ ...opts, env, providerBinding: providerBindingForResume("antigravity", "saved") });
  const failure = await result.catch((e: unknown) => e);
  expect(failure).toMatchObject({ failure: { stage: method + "Session", kind: "protocol-error",
    message: expect.stringContaining("Model not found: qwen3-coder.") } });
  expect(JSON.stringify(failure)).not.toMatch(/fixture-|example\.test|data\.json|settings\.yaml|session\/|Internal error/);
  expect(failure).not.toHaveProperty("rawMessage");
});

it("removes private values before clipping the provider's reason", async () => {
  const { adapter, opts, prompt } = setup({ id: "opencode" });
  const reason = "Request refused. Authorization: Bearer fixture-session api-key: fixture-key " +
    "https://example.test/auth?access_token=fixture-grant ~/private/config.json";
  await adapter.newSession({ ...opts, env: { FIXTURE_PROMPT_ERROR: JSON.stringify({
    code: -32603, message: "Internal error: " + reason,
  }) } });
  const error = await prompt("hello").catch((e: unknown) => e);
  expect(error).toMatchObject({ message: expect.stringContaining("Request refused.") });
  expect(JSON.stringify(error)).not.toMatch(/fixture-|example\.test|config\.json|private/);
  expect(error).not.toHaveProperty("rawMessage");
});

it("reads the quota tag even when the text does not name a limit", async () => {
  const { adapter, opts, prompt } = setup({ id: "opencode" });
  const error = { code: -32603, message: "Internal error: Try tomorrow.", data: { type: "quota" } };
  await adapter.newSession({ ...opts, env: { FIXTURE_PROMPT_ERROR: JSON.stringify(error) } });
  await expect(prompt("hello")).rejects.toMatchObject({ failure: { kind: "rate-limited", message: "Try tomorrow." } });
});

it.each(["", "Internal error", "Internal error: ", "Invalid request"])("keeps the fallback without a useful reason (%j)", async message => {
  const { adapter, opts, prompt } = setup();
  await adapter.newSession({ ...opts, env: { FIXTURE_PROMPT_ERROR: JSON.stringify({ code: -32603, message }) } });
  await expect(prompt("hello")).rejects.toMatchObject({ message: "The agent could not complete the turn." });
});

it("classifies native authentication errors separately from ordinary turn endings", async () => {
  const { adapter, opts, prompt } = setup();
  await adapter.newSession(opts);
  await expect(prompt("auth failure")).rejects.toMatchObject({ failure: { kind: "auth-required", stage: "prompt" } });
  await expect(prompt("request failure")).rejects.toMatchObject({ failure: { kind: "protocol-error", stage: "prompt" } });
  for (const stopReason of ["max_tokens", "max_turn_requests", "refusal"]) {
    expect((await prompt(stopReason)).stopReason).toBe(stopReason);
  }
  expect((await prompt("hello")).stopReason).toBe("end_turn");
});

it("resumes after a launch-input change and fences activity from the retiring connection", async () => {
  const { adapter, opts, prompt, emit, updates, control } = setup();
  const { session } = await adapter.newSession({ ...opts, env: { FIXTURE_REV: "first", FIXTURE_CLOSE_TAIL: "1" } });
  const started = new Promise<void>(resolve => emit.onSessionUpdate.mockImplementationOnce(() => resolve()));
  const first = prompt("hold");
  await started;
  await adapter.capabilityPorts.runtimeConfiguration.updateCredentials({
    sessionId: opts.executionId, keys: ["FIXTURE_REV", "FIXTURE_CLOSE_TAIL"], env: { FIXTURE_REV: "second" },
    cliBinary: opts.cliBinary, authenticationContext: "second",
  });
  expect((await calls()).filter(call => call.method === "initialize")).toHaveLength(1);
  await control("release");
  await first;
  await prompt("hello");
  const records = await calls();
  expect(records.filter(call => call.method === "initialize").map(call => call.revision)).toEqual(["first", "second"]);
  expect(records.filter(call => call.method === "session/resume").map(call => call.sessionId)).toEqual([session.providerBinding.resumeId]);
  expect(records.filter(call => call.method === "close tail")).toEqual([
    expect.objectContaining({ sessionId: session.providerBinding.resumeId, pid: records[0]!.pid }),
  ]);
  expect(updates()).not.toContainEqual(expect.objectContaining(messageChunk("Retired connection output")));
  expect(emit.onAgentExit).not.toHaveBeenCalled();
  expect(new Set(records.filter(call => call.method === "session/prompt").map(call => call.pid)).size).toBe(2);
});

it("stops a queued turn while the native connection resumes and lets the next prompt run", async () => {
  const { adapter, opts, prompt, control } = setup();
  const { session } = await adapter.newSession(opts);
  await adapter.capabilityPorts.runtimeConfiguration.updateCredentials({
    sessionId: opts.executionId, keys: ["FIXTURE_REV"], env: { FIXTURE_REV: "replacement" },
    cliBinary: opts.cliBinary, authenticationContext: "replacement",
  });
  await writeFile(join(cwd, "hold-resume"), "");
  const pending = prompt("cancelled before dispatch", { turnId: "cancelled-turn" });
  void pending.catch(() => {});
  const held = await vi.waitFor(async () => {
    const resume = (await calls()).find(call => call.method === "resume held");
    expect(resume).toBeDefined();
    return resume!;
  }, { timeout: 5000 });
  await adapter.cancel({ sessionId: opts.executionId });
  await control("release-resume", held.pid);
  expect((await pending).stopReason).toBe("cancelled");
  expect((await calls()).filter(call => call.method === "session/prompt")).toEqual([]);
  expect((await prompt("hello", { turnId: "next-turn" })).stopReason).toBe("end_turn");
  expect((await calls()).filter(call => call.method === "session/prompt")).toEqual([
    expect.objectContaining({ command: "hello", sessionId: session.providerBinding.resumeId }),
  ]);
});

it("keeps a responsive long prompt alive across the ordinary RPC deadline and resets the idle watchdog on output", async () => {
  const { adapter, opts, control, prompt, emit } = setup();
  await adapter.newSession(opts);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  const started = new Promise<void>(resolve => emit.onSessionUpdate.mockImplementationOnce(() => resolve()));
  const running = prompt("hold");
  await started;
  vi.advanceTimersByTime(8 * 60_000);
  const heartbeat = new Promise<void>(resolve => emit.onSessionUpdate.mockImplementationOnce(() => resolve()));
  await control("heartbeat");
  await heartbeat;
  vi.advanceTimersByTime(8 * 60_000);
  await control("release");
  expect((await running).stopReason).toBe("end_turn");
});

it("expires an unresponsive turn and reopens the saved native session on the next prompt", async () => {
  const { adapter, opts, prompt, emit } = setup();
  await adapter.newSession(opts);
  const pid = (await calls()).find(call => call.method === "initialize")!.pid;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  const started = new Promise<void>(resolve => emit.onSessionUpdate.mockImplementationOnce(() => resolve()));
  const expired = expect(prompt("hold")).rejects.toThrow(/timed out/i);
  await started;
  advanceDeadlineAndRestoreTimers(11 * 60_000);
  await expired;
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  expect((await prompt("hello")).stopReason).toBe("end_turn");
  expect((await calls()).filter(call => call.method === "session/resume")).toHaveLength(1);
});

it("keeps a Local OpenCode shell through Stop and forty quiet minutes, then reaps after its own Stop", async () => {
  const { adapter, opts, prompt, updates } = setup({ backgroundCommands: openCodeDescriptor.backgroundCommands });
  await adapter.newSession(opts);
  const tasks = () => updates().filter(u => u.sessionUpdate === "background_tasks_update").at(-1)?.tasks;
  await prompt("start background shell");
  await vi.waitFor(() => expect(tasks()).toMatchObject([
    { command: "npm run dev", taskType: "opencode_shell", canStop: true, canOpen: false },
  ]));
  const target = { sessionId: opts.executionId, taskId: tasks()![0]!.taskId };
  await adapter.cancel({ sessionId: opts.executionId, foregroundPrompt: true });
  expect(tasks()?.[0]?.taskId).toBe(target.taskId);
  const followup = prompt("hold without output");
  await vi.waitFor(async () => expect((await calls()).some(c => c.command === "hold without output")).toBe(true));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  await adapter.cancel({ sessionId: opts.executionId });
  await followup;
  advanceDeadlineAndRestoreTimers(40 * 60_000);
  await prompt("second");
  expect((await calls()).filter(c => c.method === "initialize")).toHaveLength(1);
  expect(tasks()?.[0]?.taskId).toBe(target.taskId);
  const ports = resolveAgentCapabilityPorts(adapter).backgroundWork!;
  await Promise.all([ports.stopTask!(target), ports.stopTask!(target)]);
  expect(tasks()).toEqual([]);
  expect(updates().filter(u => u.sessionUpdate === "background_tasks_update").at(-1)).toMatchObject({ stoppedTaskIds: [target.taskId] });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  await prompt("third");
  advanceDeadlineAndRestoreTimers(30 * 60_000);
  await vi.waitFor(async () => expect((await calls()).filter(c => c.method === "session/close")).toHaveLength(1));
});

it.each(["chat Stop", "close", "quit", "crash"])("ends a detached OpenCode shell on %s before clearing the list", async boundary => {
  const { adapter, opts, prompt, updates, control, emit } = setup({ backgroundCommands: openCodeDescriptor.backgroundCommands });
  await adapter.newSession(opts);
  const tasks = () => updates().filter(u => u.sessionUpdate === "background_tasks_update").at(-1)?.tasks;
  await prompt("start detached shell");
  await vi.waitFor(() => expect(tasks()?.[0]?.canStop).toBe(true));
  const pid = (await calls()).find(c => c.method === "detached")!.shellPid!;
  const start = (await readProcesses()).get(pid)!.start;
  if (boundary === "chat Stop") await adapter.cancel({ sessionId: opts.executionId });
  if (boundary === "close") await adapter.disposeSession(opts.executionId);
  if (boundary === "quit") await adapter.dispose();
  if (boundary === "crash") {
    await control("disconnect");
    await vi.waitFor(() => expect(emit.onAgentExit).toHaveBeenCalled(), { timeout: 4000 });
  }
  expect((await readProcesses()).get(pid)?.start).not.toBe(start);
  expect(tasks()).toEqual([]);
  expect(updates().filter(u => u.sessionUpdate === "background_tasks_update").at(-1)?.stoppedTaskIds).toHaveLength(1);
});

it("does not supervise OpenCode commands on another computer", async () => {
  const { adapter, opts, prompt, ctx, updates } = setup({ backgroundCommands: openCodeDescriptor.backgroundCommands });
  Object.assign(ctx, { onHost: true });
  await adapter.newSession(opts);
  await prompt("start background shell");
  expect(updates().some(u => u.sessionUpdate === "background_tasks_update")).toBe(false);
});

it("reaps an idle process and reopens its native session for the next prompt", async () => {
  const { adapter, opts, prompt } = setup();
  const { session } = await adapter.newSession(opts);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  await prompt("first");
  advanceDeadlineAndRestoreTimers(30 * 60_000);
  await vi.waitFor(async () => expect((await calls()).filter(call => call.method === "session/close")).toHaveLength(1));
  await prompt("second");
  expect((await calls()).filter(call => call.method === "session/resume").map(call => call.sessionId)).toEqual([session.providerBinding.resumeId]);
});

it("refuses to start or run a turn while the provider rejects the checkout, before the agent sees either", async () => {
  const refuse = join(cwd, "refuse");
  const { adapter, opts, prompt } = setup({
    checkoutRefusal: async dir => existsSync(join(dir, "refuse")) ? "Checkout refused" : undefined,
  });
  await writeFile(refuse, "");
  const refused = (stage: string) => ({ failure: { kind: "protocol-error", stage, message: "Checkout refused" } });
  await expect(adapter.newSession(opts)).rejects.toMatchObject(refused("newSession"));
  await rm(refuse);
  await adapter.newSession(opts);
  await writeFile(refuse, "");
  await expect(prompt("hello")).rejects.toMatchObject(refused("prompt"));
  expect((await calls()).filter(call => call.method === "session/prompt")).toEqual([]);
});

describe("a session with a guard", () => {
  const guarded = (guard: AcpSessionGuard) => setup({ launch: ({ cwd, env }) => ({ cwd, env: { FIXTURE_AUDIT: "1", ...env }, args: [fixture], guard }) });
  const opened = async () => (await calls()).filter(call => /^session\/(new|load|resume)$/.test(call.method)).length;

  it("opens the chat's own only once the guard has checked, and shows nothing of the check", async () => {
    let checked: unknown;
    const { adapter, opts, updates } = guarded({ decide: () => "ask", check: async request => {
      checked = await request("session/new", { cwd, mcpServers: [] });
      expect(await opened()).toBe(1);
    } });
    const { session } = await adapter.newSession({ ...opts, env: { FIXTURE_COMMAND_CATALOG: "1" } });
    expect(await opened()).toBe(2);
    expect(session.providerBinding.resumeId).not.toBe((checked as { sessionId: string }).sessionId);
    expect(updates().filter(update => update.sessionUpdate === "available_commands_update")).toHaveLength(1);
  });

  it("opens none, and ends the process, when the check fails", async () => {
    const { adapter, opts } = guarded({ decide: () => "ask", check: async () => { throw new Error("limits missing"); } });
    await expect(adapter.newSession(opts)).rejects.toThrow("limits missing");
    expect(await opened()).toBe(0);
  });

  it("says to sign in when the check meets no sign-in", async () => {
    const { adapter, opts } = guarded({ decide: () => "ask", check: async request => { await request("session/load", { sessionId: "x", cwd, mcpServers: [] }); } });
    await expect(adapter.newSession({ ...opts, env: { FIXTURE_LOAD_ERROR: "-32000" } })).rejects.toMatchObject({ failure: { kind: "auth-required" } });
  });

  it("answers itself only what the guard allows, once", async () => {
    let said: "allow" | "ask" = "allow";
    const decide = vi.fn(() => said);
    const { adapter, opts, prompt, emit } = guarded({ decide, check: async () => {} });
    await adapter.newSession(opts);
    expect((await prompt("gate")).stopReason).toBe("end_turn");
    expect(emit.onPermissionRequest).not.toHaveBeenCalled();
    said = "ask";
    const turn = prompt("gate");
    await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(1));
    const [, permissionId] = emit.onPermissionRequest.mock.calls[0]!;
    resolveAgentCapabilityPorts(adapter).interaction!.respondToPermission!({ permissionId, response: { outcome: { outcome: "cancelled" } } });
    await turn;
    const outcomes = (await calls()).filter(call => call.method === "permission reply").map(call => call.outcome);
    expect(outcomes).toEqual([{ outcome: "selected", optionId: "this-edit" }, { outcome: "cancelled" }]);
    // One that offers no single yes is a person's to answer.
    said = "allow";
    void prompt("persistent gate").catch(() => {});
    await vi.waitFor(() => expect(emit.onPermissionRequest).toHaveBeenCalledTimes(2));
  });

  it("stops the turn at the first tool that ran without a question where its mode asks", async () => {
    const unasked = vi.fn((_tool: string, _modeId: string | undefined, _input?: unknown): string | undefined => "It didn't ask.");
    const { adapter, opts, prompt, updates } = guarded({ decide: () => "allow", check: async () => {}, unasked });
    await adapter.newSession(opts);
    const said = () => updates().filter(update => update.sessionUpdate === "error_notice").map(update => update.message);
    const cancelled = async () => (await calls()).filter(call => call.method === "session/cancel").length;
    // One it asked about, even if Zeros answered.
    await prompt("gate");
    expect(unasked).not.toHaveBeenCalled();
    await prompt("matrix", { turnId: "turn-b" });
    // The agent may end its turn before it has read the cancel.
    await vi.waitFor(async () => expect([said(), await cancelled()]).toEqual([["It didn't ask."], 1]));
    expect(unasked.mock.calls[0]).toEqual(["read_file", "build", { path: "notes.md" }]);
    unasked.mockReturnValue(undefined);
    await prompt("matrix", { turnId: "turn-c" });
    unasked.mockClear();
    await resolveAgentCapabilityPorts(adapter).runtimeConfiguration!.setConfigOption!({ sessionId: opts.executionId, configId: permissionPosture, value: "bypass" });
    await prompt("matrix", { turnId: "turn-d" });
    expect(unasked).not.toHaveBeenCalled();
    expect([said(), await cancelled()]).toEqual([["It didn't ask."], 1]);
  });

  it("takes nothing that a restored chat replays for such a tool", async () => {
    const { adapter, opts, updates } = guarded({ decide: () => "ask", check: async () => {}, unasked: () => "It didn't ask." });
    await adapter.loadSession({ ...opts, providerBinding: providerBindingForResume("fixture", "imported-native-session"), hasLocalTranscript: false, env: { FIXTURE_REPLAY_TOOL: "1" } });
    expect(updates()).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call", toolCallId: "earlier" }));
    expect(updates()).not.toContainEqual(expect.objectContaining({ sessionUpdate: "error_notice" }));
  });
});

it("keeps a final Antigravity quota warning as a failed turn even with usage", async () => {
  const { adapter, opts, prompt, updates } = setup({ id: "antigravity", onSessionUpdate: antigravityProvider.onSessionUpdate });
  await adapter.newSession(opts);
  await expect(prompt("quota warning")).rejects.toMatchObject({
    failure: { kind: "rate-limited", message: "Quota exceeded for this model.", stage: "prompt" },
  });
  expect(updates().filter(update => update.sessionUpdate === "error_notice")).toHaveLength(0);
  await expect(prompt("empty", { turnId: "turn-b" })).resolves.toMatchObject({ stopReason: "end_turn" });
});

it("lets a later Antigravity reply supersede a quota warning", async () => {
  const { adapter, opts, prompt, updates } = setup({ id: "antigravity", onSessionUpdate: antigravityProvider.onSessionUpdate });
  await adapter.newSession(opts);
  await expect(prompt("quota recovered")).resolves.toMatchObject({ stopReason: "end_turn" });
  expect(updates().filter(update => update.sessionUpdate === "error_notice")).toHaveLength(0);
});
