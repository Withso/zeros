// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { FindHistoryHost } from "../find/find-history";
import { useFindHistory } from "../find/use-find-history";
import { BLANK, MAX_MESSAGES_PER_CHAT, useSessionsStore } from "../sessions-store";
import type { AgentMessage, AgentSessionState } from "../use-agent-session";

const text = (id: string) => ({ id, kind: "text", role: "agent", text: id, createdAt: 1 }) as AgentMessage;
const session = () => useSessionsStore.getState().sessions.chat!;

function setup(slot: Partial<AgentSessionState>, readPage: Parameters<typeof useFindHistory>[0]["readPage"]): FindHistoryHost<Pick<AgentSessionState, "leadingPrompt">> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSessionsStore.getState().setSession("chat", { ...BLANK, sessionId: "s", executionId: "e", status: "ready", transcriptState: "resident", ...slot } as AgentSessionState);
  let host!: ReturnType<typeof setup>;
  const refs = { surfaceActiveRef: { current: true }, requestRef: { current: null }, epochRef: { current: 0 } };
  const Probe = () => {
    host = useFindHistory({ chatId: "chat", ...refs, readPage });
    return null;
  };
  act(() => createRoot(document.createElement("div")).render(createElement(Probe)));
  return host;
}
afterEach(() => {
  useSessionsStore.getState().removeSession("chat");
  vi.unstubAllGlobals();
});

it("keeps a full chat whole while its older messages are read, so what was read still follows on", async () => {
  const messages = Array.from({ length: MAX_MESSAGES_PER_CHAT }, (_, index) => text(`m${index}`));
  const host = setup({ messages }, async () => ({ older: [text("old"), messages[3]], cachedPage: null }));
  expect((await host.read("m0"))?.messages.map(({ id }) => id)).toEqual(["old"]);
  expect(session().historyExpanded).toBe(true);
  expect(session().messages).toBe(messages);
  host.publish([text("old")], null);
  expect(session().messages).toHaveLength(MAX_MESSAGES_PER_CHAT + 1);
  expect(session().messages[0].id).toBe("old");
});

it("can't tell when a read fails, or when this Mac's copy of a cloud chat has ended", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const failing = setup({ messages: [text("m0")] }, async () => { throw new Error("offline"); });
  expect(await failing.read("m0")).toBeNull();
  const cloud = { owner: "o", epoch: "1", revision: 1 };
  const copy = setup({
    messages: [text("m0")], cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    transcriptState: "loading", transcriptPresentation: { cloudCache: cloud },
  } as unknown as Partial<AgentSessionState>, async () => ({ older: [], cachedPage: null }));
  expect(copy.loaded()).not.toBeNull();
  expect(await copy.read("m0")).toBeNull();
});
