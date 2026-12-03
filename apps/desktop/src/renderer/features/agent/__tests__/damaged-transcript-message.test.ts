// @vitest-environment jsdom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { setActiveBridge } from "../../../platform/bridge/active-bridge";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import { decodeCloudTranscriptWindow, decodeLocalTranscriptWindow, decodeNativeCloudTranscriptWindow,
  encodeCloudTranscriptWindow, encodeLocalTranscriptWindow } from "../../../state/local-transcript-cache";
import { fromPersistedMessage, windowMessagesSnapshot } from "../agent-history-client";
import { MessageView, type RendererContext } from "../renderers";
import { defaultRegistry } from "../renderers/registry";
import type { AgentTextMessage } from "../use-agent-session";
import { capMessagesKeepingLeadingPrompt, presentLeadingPrompt } from "../transcript-leading-prompt";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { partitionTurnSequence } from "../turn-partition";

const cloudChat = cloudScopedId({
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
}, "chat");
const message = (id: string, role: "user" | "agent", text: unknown) => ({
  id, kind: "text", role, text, createdAt: 1,
});
const wire = (value: ReturnType<typeof message>) => ({
  msgId: value.id, kind: value.kind, payload: JSON.stringify(value), createdAt: value.createdAt,
});

afterEach(() => setActiveBridge(null));

it("loads legacy Local messages with empty or stale envelope kinds", async () => {
  const prompt = message("u1", "user", "Legacy prompt");
  const answer = message("a1", "agent", "Legacy answer");
  const request = vi.fn(async () => ({ type: "WORKSPACE_RESULT", result: {
    messages: [{ ...wire(answer), kind: "message" }],
    turnOpening: { ...wire(prompt), kind: "" },
  } }));
  setActiveBridge({ request } as unknown as RuntimeClient);
  expect(await windowMessagesSnapshot("legacy-local", 1)).toMatchObject({ messages: [answer], leadingPrompt: prompt });
});

it("keeps an orphaned provisional Local tool inspectable alongside compatible legacy tools", () => {
  const pending = {
    id: "tool", kind: "tool", createdAt: 1, toolKind: "execute", title: "Running shell command", status: "pending",
  };
  const decode = (value: typeof pending) => fromPersistedMessage({ msgId: value.id, kind: value.kind, createdAt: value.createdAt, payload: JSON.stringify(value) }, "local");
  const described = { ...pending, rawInput: { command: "echo fixture" } };
  const working = { ...pending, toolCallId: "call-1" };
  for (const valid of [described, working]) expect(decode(valid)).toEqual(valid);
  const payload = { ...pending, updatedAt: "legacy-stamp" };
  const decoded = decode(payload)!;
  const fallback = { id: pending.id, kind: "unknown", createdAt: 1, rawPayload: payload };
  expect(partitionTurnSequence([decoded], { live: false })).toEqual([{ kind: "output", key: pending.id, events: [fallback] }]);
  const cache = decodeLocalTranscriptWindow(JSON.stringify({ version: 1, messages: [payload] }));
  expect(cache?.messages).toEqual([fallback]);
});

it("contains a throwing message renderer and exposes its payload", () => {
  function FixtureText({ message }: { message: AgentTextMessage }) {
    if (message.id === "broken") throw new Error("Fixture renderer failed");
    return createElement("p", null, message.text);
  }
  const registry = { ...defaultRegistry, text: { ...defaultRegistry.text, agent: FixtureText } };
  const ctx = { chatId: "fixture", subagentChildren: new Map() } as RendererContext;
  const rows: AgentTextMessage[] = ["Before", "Broken payload", "After"].map((text, index) => ({
    id: index === 1 ? "broken" : String(index), kind: "text", role: "agent", text, createdAt: index,
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const expectedError = (event: ErrorEvent) => {
    if (event.error?.message === "Fixture renderer failed") event.preventDefault();
  };
  window.addEventListener("error", expectedError);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const root = createRoot(host);
  try {
    flushSync(() => root.render(rows.map(message => createElement(MessageView, { key: message.id, message, ctx, registry }))));
    expect(host.textContent).toContain("Before");
    expect(host.textContent).toContain("After");
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    expect(toggle.textContent).toContain("Tool");
    flushSync(() => toggle.click());
    expect(host.textContent).toContain("Broken payload");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    window.removeEventListener("error", expectedError);
    consoleError.mockRestore();
  }
});

it.each([
  ["invalid JSON", "text", "{invalid"],
  ["damaged tool body", "tool", JSON.stringify({ id: "broken", kind: "tool", createdAt: 1, content: {} })],
  ["damaged question body", "question", JSON.stringify({ id: "broken", kind: "question", createdAt: 1, questions: [null] })],
  ["damaged question answers", "tool", JSON.stringify({ id: "broken", kind: "tool", createdAt: 1, toolCallId: "q1",
    title: "User input", toolKind: "question", status: "completed", rawOutput: { zerosQuestion: { outcome: "answered", answers: [null] } } })],
  ["damaged wakeup reason", "text", JSON.stringify({ ...message("broken", "agent", "Wakeup"), wakeupNotice: { source: "loop_wakeup", reason: {} } })],
  ["damaged model fallback", "text", JSON.stringify({ ...message("broken", "agent", "Fallback"), modelFallback: { provider: "codex", toModel: {} } })],
  ["damaged turn files", "text", JSON.stringify({ ...message("broken", "user", "Change files"), turnSummary: { files: [null] } })],
  ["damaged turn usage", "text", JSON.stringify({ ...message("broken", "user", "Change files"), turnSummary: { usage: { perModel: [null] } } })],
])("keeps %s inspectable from its persisted envelope", (_description, kind, payload) => {
  expect(fromPersistedMessage({ msgId: "broken", kind, createdAt: 1, payload })).toMatchObject({
    id: "broken", kind: "unknown", createdAt: 1, rawPayload: expect.anything(),
  });
});

it("keeps a damaged user prompt and its reply separate from the previous turn", () => {
  const first = message("u1", "user", "First question");
  const firstAnswer = message("a1", "agent", "First answer");
  const damaged = message("u2", "user", { fixture: "Damaged prompt" });
  const secondAnswer = message("a2", "agent", "Second answer");
  const messages = [first, firstAnswer, damaged, secondAnswer].map(value => fromPersistedMessage(wire(value))!);
  const turns = groupMessagesIntoTurns(messages);
  expect(turns.map(turn => ({ prompt: turn.userPrompt, turnId: turn.recordedTurnId, events: turn.events }))).toEqual([
    { prompt: first, turnId: first.id, events: [firstAnswer] },
    { prompt: null, turnId: damaged.id, events: [expect.objectContaining({ kind: "unknown", rawPayload: damaged }), secondAnswer] },
  ]);
});

it("retains a damaged opening outside the transcript page in Local and Cloud", async () => {
  const opening = { ...message("u1", "user", "Change files"), turnSummary: { files: [null] } };
  const reply = message("a1", "agent", "Healthy reply");
  const result = { messages: [wire(reply)], turnOpening: wire(opening) };
  const request = vi.fn(async () => ({ type: "WORKSPACE_RESULT", result }));
  setActiveBridge({ request } as unknown as RuntimeClient);

  const local = await windowMessagesSnapshot("personal-local", 1);
  const cloud = decodeNativeCloudTranscriptWindow({ range: {
    fromIndex: 1, toIndex: 2, revision: 1, messageCount: 2,
    rows: [{ ...wire(reply), index: 1 }], turnOpening: wire(opening),
  }, pending: null }, "fixture-owner", 1);
  const damaged = { id: opening.id, kind: "unknown", rawPayload: opening, userTurn: {} };
  expect(local.leadingPrompt).toMatchObject(damaged);
  expect(cloud?.leadingPrompt).toMatchObject(damaged);
  expect(capMessagesKeepingLeadingPrompt([fromPersistedMessage(wire(opening))!, ...local.messages], 1, null).leadingPrompt)
    .toMatchObject(damaged);

  const localRecord = encodeLocalTranscriptWindow({ messages: local.messages, leadingPrompt: local.leadingPrompt ?? null })!;
  const cloudRecord = encodeCloudTranscriptWindow(cloud!)!;
  for (const cached of [decodeLocalTranscriptWindow(localRecord.json), decodeCloudTranscriptWindow(cloudRecord.json)]) {
    expect(cached?.messages).toEqual([reply]);
    expect(cached?.leadingPrompt).toMatchObject(damaged);
    const [turn] = groupMessagesIntoTurns(presentLeadingPrompt(cached!.messages, cached!.leadingPrompt));
    expect(turn.recordedTurnId).toBe(opening.id);
    expect(turn.events).toEqual([expect.objectContaining(damaged), reply]);
  }
});

it.each([
  ["Local", encodeLocalTranscriptWindow, decodeLocalTranscriptWindow],
  ["Cloud", encodeCloudTranscriptWindow, decodeCloudTranscriptWindow],
] as const)("preserves the opening when the %s byte cut crosses a damaged steer", (_placement, encode, decode) => {
  const opening = message("u1", "user", "x".repeat(700));
  const olderOutput = message("a1", "agent", "y".repeat(2500));
  const steer = { ...message("s1", "user", {}), steeredTurnId: opening.id };
  const reply = message("a2", "agent", "Recent reply");
  const messages = [opening, olderOutput, steer, reply].map(value => fromPersistedMessage(wire(value))!);
  const window = { messages, leadingPrompt: null };

  const roomy = encode(window, 1400)!;
  expect(decode(roomy.json)).toEqual({ leadingPrompt: opening, messages: [messages[2], reply] });
  const tight = encode(window, 1000)!;
  expect(tight.bytes).toBeLessThanOrEqual(1000);
  expect(decode(tight.json)).toEqual({ leadingPrompt: opening, messages: [reply] });
});

it.each([
  message("a2", "agent", { synthetic: "Damaged text body" }),
  { ...message("a2", "agent", "Fallback"), modelFallback: {
    provider: "codex", fromModel: "gpt-5", toModel: {}, scope: "session", reason: "unknown",
  } },
])("renders one collapsed fallback for a damaged row across Local and Cloud chat switches (%j)", async bad => {
  const prompt = message("u1", "user", "Fix the login redirect");
  const answer = message("a3", "agent", "Added a test for the redirect.");
  const entries = new Map([
    ["personal-local", [wire(prompt), wire(bad), wire(answer)]],
    ["legacy-organization-local", [wire(message("u2", "user", "Other Local chat"))]],
    [cloudChat, [wire(prompt), wire(bad), wire(answer)]],
  ]);
  const request = vi.fn(async ({ params }: { params: { chatId: string } }) => ({
    type: "WORKSPACE_RESULT", result: { messages: entries.get(params.chatId) },
  }));
  setActiveBridge({ request } as unknown as RuntimeClient);

  for (const chatId of ["personal-local", "legacy-organization-local", cloudChat, "personal-local"]) {
    const { messages } = await windowMessagesSnapshot(chatId, 25);
    if (chatId === "legacy-organization-local") {
      expect(messages).toEqual([message("u2", "user", "Other Local chat")]);
      continue;
    }
    const turns = groupMessagesIntoTurns(messages);
    expect(turns).toHaveLength(1);
    const outputs = partitionTurnSequence(turns[0].events, { live: false }).filter(segment => segment.kind === "output");
    expect(outputs.flatMap(segment => segment.events)).toEqual([messages[1], answer]);
    expect(messages.map(row => row.id)).toEqual(["u1", "a2", "a3"]);
    expect(messages[1]).toMatchObject({ id: bad.id, kind: "unknown", rawPayload: bad });
    expect(messages[2]).toEqual(answer);
    const html = renderToStaticMarkup(createElement(MessageView, {
      message: messages[1],
      ctx: { chatId, subagentChildren: new Map() } as RendererContext,
    }));
    expect(html).toContain(">Tool<");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Damaged text body");
  }
});
