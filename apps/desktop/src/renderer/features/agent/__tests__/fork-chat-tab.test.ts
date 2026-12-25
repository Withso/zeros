import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatThread } from "../../../state/store";
import type { AgentMessage } from "../use-agent-session";

const loadFullTranscript = vi.fn();
const deliverTextAttachmentToChat = vi.fn();
const workspace = { chats: [] as ChatThread[] };
vi.mock("../agent-history-client", () => ({ loadFullTranscript }));
vi.mock("../../../state/workspace-store", () => ({ useWorkspaceStore: { getState: () => workspace } }));
vi.mock("../composer-text-attachment-delivery", () => ({
  deliverTextAttachmentToChat,
  trackPendingTextAttachmentDelivery: () => {},
}));

const { canForkChat, forkChatFromLatestTurn, latestForkableTurn } = await import("../fork-chat-tab");
const { BLANK, useSessionsStore } = await import("../sessions-store");

const prompt = (id: string, text = id): AgentMessage =>
  ({ kind: "text", role: "user", id, text, createdAt: 1 }) as AgentMessage;
const answer = (id: string, text: string): AgentMessage =>
  ({ kind: "text", role: "agent", id, text, createdAt: 1 }) as AgentMessage;
const read = (id: string): AgentMessage =>
  ({ kind: "tool", id, toolCallId: id, title: "Read", toolKind: "read", status: "completed", createdAt: 1, updatedAt: 1 }) as AgentMessage;

const chat: ChatThread = {
  id: "chat", folder: "/repo", kind: "chat", agentId: "claude", agentName: "Claude", model: null,
  effort: "high", permissionMode: "tool-approval", title: "Race", createdAt: 1, updatedAt: 1,
};

function seed(messages: AgentMessage[], status: "ready" | "streaming" = "ready", extra = {}) {
  useSessionsStore.setState({
    sessions: { chat: { ...BLANK, agentId: "claude", status, messages, ...extra } },
    pendingLocalTurns: {},
  });
}

beforeEach(() => {
  loadFullTranscript.mockReset();
  deliverTextAttachmentToChat.mockReset();
  useSessionsStore.setState({ sessions: {}, pendingLocalTurns: {} });
});

it("makes no chat of this Mac in a workspace on another computer", () => {
  const at = "44444444-4444-4444-8444-444444444444", host = "33333333-3333-4333-8333-333333333333";
  const there = { ...chat, id: `remote:${host}:${at}:55555555-5555-4555-8555-555555555555`, folder: `remote://${host}/${at}` };
  useSessionsStore.setState({ sessions: { [there.id]: { ...BLANK, agentId: "claude", status: "ready", messages: [prompt("p1"), answer("a1", "Done")] } } });
  const dispatch = vi.fn();
  forkChatFromLatestTurn(there, dispatch);
  expect([canForkChat(there), dispatch.mock.calls]).toEqual([false, []]);
});

describe("latestForkableTurn", () => {
  const history = [prompt("p1"), read("r1"), answer("a1", "Found it"), prompt("p2"), read("r2"), answer("a2", "Fixed")];

  it("forks through the newest answered turn", () => {
    expect(latestForkableTurn(history, false)).toBe("p2");
  });

  it("skips the turn in flight and turns without an answer", () => {
    expect(latestForkableTurn(history, true)).toBe("p1");
    expect(latestForkableTurn([...history, prompt("p3"), read("r3")], false)).toBe("p2");
    expect(latestForkableTurn([prompt("p1"), read("r1")], false)).toBeNull();
    expect(latestForkableTurn([prompt("p1"), answer("a1", "Done")], true)).toBeNull();
  });

  it("ignores queued prompts", () => {
    const queued = { ...prompt("q"), queued: true } as AgentMessage;
    expect(latestForkableTurn([...history, queued], false)).toBe("p2");
  });
});

describe("canForkChat", () => {
  it("needs a finished turn in a resident transcript", () => {
    seed([prompt("p1"), answer("a1", "Done")]);
    expect(canForkChat(chat)).toBe(true);
    seed([prompt("p1"), answer("a1", "Done")], "streaming");
    expect(canForkChat(chat)).toBe(false);
    seed([prompt("p1")]);
    expect(canForkChat(chat)).toBe(false);
  });

  it("lets an idle chat with saved history fork from a read", () => {
    seed([], "ready", { hasTranscript: true });
    expect(canForkChat(chat)).toBe(true);
    useSessionsStore.setState({ sessions: {} });
    expect(canForkChat(chat)).toBe(false);
    expect(canForkChat({ ...chat, sessionId: "execution" })).toBe(true);
    expect(canForkChat({ ...chat, kind: "terminal", sessionId: "execution" })).toBe(false);
  });
});

describe("forkChatFromLatestTurn", () => {
  it("opens the fork at once and attaches the transcript through the latest finished turn", async () => {
    loadFullTranscript.mockResolvedValue({
      complete: true,
      messages: [prompt("p1", "First ask"), answer("a1", "First answer"), prompt("p0", "Older"), answer("a0", "Older answer"), prompt("p2", "Second ask"), read("r2")],
    });
    // Resident rows decide availability; the read decides the cut.
    seed([prompt("p1", "First ask"), answer("a1", "First answer"), prompt("p2", "Second ask"), read("r2")], "streaming");
    const dispatch = vi.fn((action: { type: string; chat?: ChatThread }) => { if (action.chat) workspace.chats = [action.chat]; });
    forkChatFromLatestTurn(chat, dispatch as Parameters<typeof forkChatFromLatestTurn>[1]);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "ADD_CHAT", chat: expect.objectContaining({ sourceChatId: "chat", folder: "/repo" }),
    }));
    const fresh = dispatch.mock.calls[0][0].chat!;
    await vi.waitFor(() => expect(deliverTextAttachmentToChat).toHaveBeenCalled());
    const [target, attachment] = deliverTextAttachmentToChat.mock.calls[0];
    expect(target).toBe(fresh.id);
    expect(attachment.text).toContain("Older answer");
    expect(attachment.text).not.toContain("Second ask");
  });

  it("does nothing while no turn has finished", () => {
    seed([prompt("p1")], "streaming");
    const dispatch = vi.fn();
    forkChatFromLatestTurn(chat, dispatch);
    expect(dispatch).not.toHaveBeenCalled();
    expect(loadFullTranscript).not.toHaveBeenCalled();
  });
});
