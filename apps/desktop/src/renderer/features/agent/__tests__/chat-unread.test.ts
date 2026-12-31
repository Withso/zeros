import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { beforeEach, describe, expect, it } from "vitest";

import {
  CHAT_UNREAD_LIMIT,
  chatFinishedUnread,
  chatUnread,
  unreadOfChats,
  remoteWorkspaceUnread,
  startChatUnreadTracking,
  closedChats,
  finishedChats,
  forgetChatUnread,
  forgetRemoteUnread,
  markChatUnread,
  newestUnreadChatInFolder,
  noteChatsFinished,
  registerChatInView,
  resetChatUnreadForTests,
  setChatsInView,
  subscribeChatsInView,
} from "../chat-unread";
import { BLANK, useSessionsStore } from "../sessions-store";
import type { AgentSessionState } from "../use-agent-session";

const STORAGE_KEY = "zeros-chat-unread-v1";
let values: Map<string, string>;

function installStorage(): void {
  values = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
}

const stored = (): unknown => {
  const raw = values.get(STORAGE_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
};

const slot = (overrides: Partial<AgentSessionState> = {}) =>
  ({ ...BLANK, agentId: "claude", ...overrides }) as AgentSessionState;
const snapshot = (
  sessions: Record<string, AgentSessionState>,
  extra: { pendingLocalTurns?: Record<string, string>; cancellingChats?: Set<string> } = {},
) => ({
  sessions,
  pendingLocalTurns: extra.pendingLocalTurns ?? {},
  cancellingChats: extra.cancellingChats ?? new Set<string>(),
});

beforeEach(() => {
  installStorage();
  resetChatUnreadForTests();
});

describe("finishedChats", () => {
  const working = slot({ status: "streaming" });
  const done = slot({ status: "ready", lastStopReason: "end_turn" });

  it("reports a chat whose agent went from working to done", () => {
    expect(finishedChats(snapshot({ a: working }), snapshot({ a: done }))).toEqual(["a"]);
    // A finished local send (the optimistic turn) counts too.
    expect(
      finishedChats(
        snapshot({ a: slot({ status: "ready" }) }, { pendingLocalTurns: { a: "turn" } }),
        snapshot({ a: done }),
      ),
    ).toEqual(["a"]);
  });

  it.each(["/personal/project", "/organization/project", "cloud://org/workspace"])(
    "keeps %s unread clear between queued turns",
    (cwd) => {
      const pending = slot({ ...done, cwd, messages: [{
        kind: "text", role: "user", id: "queued", text: "Follow up", createdAt: 2, queued: true,
      }] });
      expect(finishedChats(snapshot({ a: working }), snapshot({ a: pending }))).toEqual([]);
      const reloaded = slot({ ...pending, queuePaused: true, queuePauseReason: "reload" });
      expect(finishedChats(snapshot({ a: working }), snapshot({ a: reloaded }))).toEqual([]);
      const paused = slot({ ...pending, queuePaused: true, queuePauseReason: "turn-failed" });
      expect(finishedChats(snapshot({ a: working }), snapshot({ a: paused }))).toEqual(cwd.startsWith("cloud:") ? [] : ["a"]);
      expect(finishedChats(snapshot({ a: pending }), snapshot({ a: working }))).toEqual([]);
      expect(finishedChats(snapshot({ a: working }), snapshot({ a: done }))).toEqual(["a"]);
    },
  );

  it("reports a turn that ended in a failure, which also wants a look", () => {
    expect(
      finishedChats(snapshot({ a: working }), snapshot({ a: slot({ status: "failed", error: "boom" }) })),
    ).toEqual(["a"]);
  });

  it("waits for the Cloud outbox receipt after the native turn ends", () => {
    const outbox = { rows: [], states: { turn: "accepted" as const }, waiting: false, pendingCount: 1 };
    const foreground = { cwd: "cloud://org/workspace", foregroundTurnId: "turn" };
    const awaitingReceipt = slot({ ...done, ...foreground, cloudOutbox: outbox });
    const settled = slot({
      ...done, ...foreground,
      cloudOutbox: { ...outbox, states: { turn: "completed" }, pendingCount: 0 },
    });
    expect(finishedChats(snapshot({ a: working }), snapshot({ a: awaitingReceipt }))).toEqual([]);
    expect(finishedChats(snapshot({ a: awaitingReceipt }), snapshot({ a: settled }))).toEqual(["a"]);
    expect(finishedChats(snapshot({ a: awaitingReceipt }), snapshot({ a: slot({ ...done, ...foreground }) }))).toEqual([]);
  });

  it("ignores a Stop, a closed session and unchanged chats", () => {
    const stopped = slot({ status: "ready", lastStopReason: "cancelled" });
    expect(finishedChats(snapshot({ a: working }), snapshot({ a: stopped }))).toEqual([]);
    expect(
      finishedChats(
        snapshot({ a: working }, { cancellingChats: new Set(["a"]) }),
        snapshot({ a: done }, { cancellingChats: new Set(["a"]) }),
      ),
    ).toEqual([]);
    expect(finishedChats(snapshot({ a: working }), snapshot({}))).toEqual([]);
    expect(finishedChats(snapshot({ a: working }), snapshot({ a: working }))).toEqual([]);
    expect(finishedChats(snapshot({ a: done }), snapshot({ a: slot({ status: "ready" }) }))).toEqual([]);
  });

  it("waits for a turn parked on the user, which hasn't finished", () => {
    const parked = slot({
      status: "streaming",
      pendingQuestions: [{ questionId: "q", request: { blocking: true, questions: [] } }] as never,
    });
    expect(finishedChats(snapshot({ a: working }), snapshot({ a: parked }))).toEqual([]);
    expect(finishedChats(snapshot({ a: parked }), snapshot({ a: done }))).toEqual(["a"]);
  });

  it("marks a Local Claude reply finished while its background task stays live", () => {
    const waitingOnTasks = slot({
      status: "ready",
      waitingForBackgroundTasks: true,
      backgroundActivity: { state: "idle", startedAt: 1 },
      backgroundTasks: [{ taskId: "t", name: "Tests", startedAt: 1, updatedAt: 1 }],
    });
    expect(finishedChats(snapshot({ a: working }), snapshot({ a: waitingOnTasks }))).toEqual(["a"]);
    expect(finishedChats(snapshot({ a: waitingOnTasks }), snapshot({ a: done }))).toEqual([]);
  });
});

describe("chat unread state", () => {
  it.each([
    slot({ cwd: "/personal", status: "auth-required" }),
    slot({ cwd: "/organization", status: "ready", error: "Interrupted after output" }),
    slot({ status: "ready", lastStopReason: "blocking_limit" }),
    slot({ status: "ready", lastStopReason: "prompt_too_long" }),
    slot({ status: "ready", turnFailed: true }),
    slot({ status: "failed", error: "Usage limit" }),
    slot({ cwd: "/personal", status: "ready", lastStopReason: "blocking_limit",
      queuePaused: true, queuePauseReason: "turn-failed", messages: [
        { kind: "text", role: "user", id: "queued", text: "Follow up", createdAt: 2, queued: true },
      ] }),
    slot({ cwd: "cloud://org/workspace", status: "ready", foregroundTurnId: "t",
      cloudTurnPresentations: { t: { startedAt: 1, endedAt: 2, source: "receipt", status: "failed" } } }),
  ])("keeps an unseen $status failure across restart until read or resumed", (ending) => {
    const working = slot({ cwd: ending.cwd, status: "streaming" });
    const done = slot({ status: "ready" });
    const track = startChatUnreadTracking();
    try {
      useSessionsStore.setState({ sessions: { a: working, b: working } });
      useSessionsStore.setState({ sessions: { a: ending, b: done } });
      expect(stored()).toEqual(["a", "b"]);
      resetChatUnreadForTests();
      expect(unreadOfChats(["b", "a"])).toBe("failed");
      expect(unreadOfChats(["b"])).toBe(true);
      useSessionsStore.setState({ sessions: { a: working, b: done } });
      expect(chatUnread("a")).toBe(false);
      useSessionsStore.setState({ sessions: { a: ending, b: done } });
      expect(unreadOfChats(["a"])).toBe("failed");
      setChatsInView(["a"]);
      expect(chatUnread("a")).toBe(false);
      markChatUnread("a");
      expect(unreadOfChats(["a"])).toBe(true);
    } finally {
      track();
      useSessionsStore.setState(useSessionsStore.getInitialState());
    }
  });

  it.each([
    ["/personal", false], ["/organization", true], ["cloud://org/workspace", false], ["cloud://org/workspace", true],
  ] as const)("corrects a late background result in %s only while unread (evicted %s)", (cwd, evicted) => {
    const store = useSessionsStore.getState();
    const sessionId = "execution", turnId = "t";
    const sendNotice = (noticeId: string, recovered = false) => store.applyBridgeUpdate({ sessionId, turnId, update: {
      sessionUpdate: "error_notice", noticeId, message: "Result", severity: recovered ? "warning" : "error",
      recoverable: recovered, code: recovered ? "claude-background-recovered" : "claude-background-failed",
    } });
    const stop = startChatUnreadTracking();
    try {
      store.setSession("chat", slot({ cwd, sessionId, foregroundTurnId: turnId, status: "streaming", messages: [
        { id: turnId, kind: "text", role: "user", text: "Run", createdAt: 1 },
      ] }));
      store.applyBridgeUpdate({ sessionId, update: { sessionUpdate: "turn_state", state: "completed", turnId, startedAt: 1, stopReason: "end_turn" } });
      expect(unreadOfChats(["chat"])).toBe(true);
      if (evicted) store.evictTranscript("chat");
      sendNotice("failed");
      expect(unreadOfChats(["chat"])).toBe("failed");
      store.applyBridgeUpdate({ sessionId, turnId: "other", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Late answer" }, messageId: "other-answer" } });
      expect(unreadOfChats(["chat"])).toBe("failed");
      sendNotice("recovered", true);
      expect(unreadOfChats(["chat"])).toBe(true);
      sendNotice("disconnected");
      expect(unreadOfChats(["chat"])).toBe("failed");
      store.applyBridgeUpdate({ sessionId, turnId, update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "All done" }, messageId: "answer" } });
      expect(unreadOfChats(["chat"])).toBe(true);
      if (evicted) expect(useSessionsStore.getState().sessions.chat.messages).toEqual([]);
      setChatsInView(["chat"]);
      setChatsInView([]);
      sendNotice("seen");
      expect(chatUnread("chat")).toBe(false);
      markChatUnread("chat");
      sendNotice("manual");
      expect(unreadOfChats(["chat"])).toBe(true);
    } finally {
      stop();
      useSessionsStore.setState(useSessionsStore.getInitialState());
    }
  });

  it("clears a persisted failure on a new send before the first row mounts", () => {
    values.set(STORAGE_KEY, JSON.stringify(["a"]));
    values.set("zeros-chat-unread-failed-v1", JSON.stringify(["a", "gone"]));
    const stop = startChatUnreadTracking();
    try {
      useSessionsStore.setState({ pendingLocalTurns: { a: "retry" } });
      expect(unreadOfChats(["a", "gone"])).toBe(false);
    } finally {
      stop();
      useSessionsStore.setState(useSessionsStore.getInitialState());
    }
  });

  it("publishes the active Workbench side chat alongside the conversation pane", () => {
    const views: string[][] = [];
    const stop = subscribeChatsInView(ids => views.push([...ids]));
    setChatsInView(["main-chat"]);
    const hide = registerChatInView("side-chat");
    expect(views.at(-1)).toEqual(["main-chat", "side-chat"]);
    noteChatsFinished(["side-chat"]);
    expect(chatUnread("side-chat")).toBe(false);
    hide();
    expect(views.at(-1)).toEqual(["main-chat"]);
    noteChatsFinished(["side-chat"]);
    expect(chatUnread("side-chat")).toBe(true);
    stop();
  });

  it("marks a finished chat that isn't on screen, and only that one", () => {
    setChatsInView(["seen"]);
    noteChatsFinished(["seen", "elsewhere"]);
    expect(chatUnread("seen")).toBe(false);
    expect(chatUnread("elsewhere")).toBe(true);
    expect(stored()).toEqual(["elsewhere"]);
  });

  it("reads a chat as soon as it comes on screen", () => {
    noteChatsFinished(["a", "b"]);
    setChatsInView(["a"]);
    expect(chatUnread("a")).toBe(false);
    expect(chatUnread("b")).toBe(true);
    expect(stored()).toEqual(["b"]);
    // Nothing on screen (another page or workspace): everything finishing is unread.
    setChatsInView([]);
    noteChatsFinished(["a"]);
    expect(chatUnread("a")).toBe(true);
  });

  it("survives a relaunch", () => {
    values.set(STORAGE_KEY, JSON.stringify(["a", 7, "", "b"]));
    resetChatUnreadForTests();
    expect(chatUnread("a")).toBe(true);
    expect(chatUnread("b")).toBe(true);
  });

  it("is bounded, keeping the most recent", () => {
    noteChatsFinished(Array.from({ length: CHAT_UNREAD_LIMIT + 5 }, (_, i) => `chat-${i}`));
    expect(chatUnread("chat-0")).toBe(false);
    expect(chatUnread(`chat-${CHAT_UNREAD_LIMIT + 4}`)).toBe(true);
    expect((stored() as string[]).length).toBe(CHAT_UNREAD_LIMIT);
  });

  it("forgets a chat whose tab closes", () => {
    noteChatsFinished(["a", "b"]);
    forgetChatUnread(["a"]);
    expect(chatUnread("a")).toBe(false);
    expect(stored()).toEqual(["b"]);
    const chats = (ids: string[], archived: string[] = []) =>
      ids.map((id) => ({ id, archived: archived.includes(id) }));
    expect(closedChats(chats(["a", "b", "c"]), chats(["a", "b", "c"], ["b"]))).toEqual(["b"]);
    // Dropping out of the list (chats reloading) or a first load never prunes.
    expect(closedChats(chats(["a", "b"]), chats(["a"]))).toEqual([]);
    expect(closedChats([], chats(["a"], ["a"]))).toEqual([]);
  });
});

describe("newestUnreadChatInFolder", () => {
  const chats = [
    { id: "old", folder: "/w", updatedAt: 1 },
    { id: "new", folder: "/w", updatedAt: 5 },
    { id: "gone", folder: "/w", updatedAt: 9, archived: true },
    { id: "other", folder: "/x", updatedAt: 9 },
  ];

  it("picks the newest live unread chat in the folder", () => {
    expect(newestUnreadChatInFolder(chats, "/w")).toBeNull();
    noteChatsFinished(["old", "new", "gone", "other"]);
    expect(newestUnreadChatInFolder(chats, "/w")).toBe("new");
    setChatsInView(["new"]);
    expect(newestUnreadChatInFolder(chats, "/w")).toBe("old");
    expect(newestUnreadChatInFolder(chats, null)).toBeNull();
  });
});

describe("chats on other computers", () => {
  const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", W = "11111111-1111-4111-8111-111111111111";
  const chat = (hostId: string, id: string) => remoteScopedId({ hostId, workspaceId: W }, id);

  it("keeps the failure with its computer, even when chat IDs match", () => {
    const a = chat(A, "one"), b = chat(B, "one");
    noteChatsFinished([a, b], new Set([a]));
    expect(remoteWorkspaceUnread(remoteWorkspaceKey({ hostId: A, workspaceId: W }))).toBe("failed");
    expect(remoteWorkspaceUnread(remoteWorkspaceKey({ hostId: B, workspaceId: W }))).toBe(true);
    forgetRemoteUnread(({ hostId }) => hostId === B);
    expect(unreadOfChats([a, b])).toBe(true);
  });

  it("turns unread when one ends off screen, is read when shown, and leaves with its computer", () => {
    setChatsInView([chat(A, "one")]);
    noteChatsFinished([chat(A, "one"), chat(A, "two"), chat(B, "three"), "local"]);
    expect(["one", "two"].map((id) => chatUnread(chat(A, id)))).toEqual([false, true]);
    setChatsInView([chat(A, "two")]);
    expect(chatUnread(chat(A, "two"))).toBe(false);
    setChatsInView([]);
    noteChatsFinished([chat(A, "two")]);
    forgetRemoteUnread(({ hostId }) => hostId === A);
    expect([chat(A, "two"), chat(B, "three"), "local"].map(chatUnread)).toEqual([true, false, true]);
  });
});

describe("markChatUnread", () => {
  it("keeps a chat marked on screen unread until it is shown again", () => {
    setChatsInView(["a", "b"]);
    markChatUnread("a");
    expect(chatUnread("a")).toBe(true);
    // The deck republishes while the chat stays on screen: still unread.
    setChatsInView(["a", "b", "c"]);
    expect(chatUnread("a")).toBe(true);
    setChatsInView(["b"]);
    expect(chatUnread("a")).toBe(true);
    setChatsInView(["a"]);
    expect(chatUnread("a")).toBe(false);
  });

  it("reads a chat marked off screen when it is shown, and persists the mark", () => {
    setChatsInView(["b"]);
    markChatUnread("a");
    expect(stored()).toEqual(["a"]);
    setChatsInView(["a"]);
    expect(chatUnread("a")).toBe(false);
  });

  it("does not spare other on-screen chats from being read", () => {
    setChatsInView(["b"]);
    noteChatsFinished(["a"]);
    setChatsInView(["a", "b"]);
    markChatUnread("b");
    setChatsInView(["a", "b", "c"]);
    expect(chatUnread("a")).toBe(false);
    expect(chatUnread("b")).toBe(true);
  });

  it("is no finished turn until one ends there", () => {
    markChatUnread("a");
    noteChatsFinished(["b"]);
    expect(["a", "b"].map(chatFinishedUnread)).toEqual([false, true]);
    noteChatsFinished(["a"]);
    expect(chatFinishedUnread("a")).toBe(true);
    setChatsInView(["a"]);
    expect(chatFinishedUnread("a")).toBe(false);
  });
});
