import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import type {
  AgentMessage,
  AgentSessionState,
  AgentTextMessage,
  AgentToolMessage,
} from "../use-agent-session";
import { beginChatScrollNavigation, CHAT_SCROLL_NAVIGATION_EVENT } from "../chat-scroll-navigation";
import { BLANK, useSessionsStore } from "../sessions-store";
import { captureScrollAnchor, restoreTargetTop } from "../chat-scroll-anchor";
import * as paging from "../transcript-paging";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";

// Like queue-workflow.test.ts, exercise the actual callbacks with deferred I/O
// and immutable session slots. No provider account or private history is needed.
const source = readFileSync(
  new URL("../agent-chat.tsx", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile(
  "chat.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const callbacks: string[] = [];
function collect(node: ts.Node): void {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    ["loadOlder", "loadThrough", "loadThroughCheckpoint", "loadOlderMatch", "probe", "settleScroll"].includes(node.name.text) &&
    node.initializer
  ) {
    const initializer = ts.isCallExpression(node.initializer)
      ? node.initializer.arguments[0]
      : node.initializer;
    callbacks.push(
      `globalThis.${node.name.text} = ${initializer.getText(ast)};`,
    );
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === "readOlderHistoryPage")
    callbacks.push(`globalThis.readOlderHistoryPage = ${node.getText(ast)};`);
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    ["useEffect", "useLayoutEffect"].includes(node.expression.text) &&
    node.arguments[0]
  ) {
    const effect = node.arguments[0].getText(ast);
    const name = effect.includes("void loadOlder()")
      ? "autoPage"
      : effect.includes("const onScroll") && effect.includes("setNearTop")
        ? "watchNearTop"
        : effect.includes("olderPageEpochRef.current += 1")
          ? "managePageEpoch"
          : null;
    if (name) callbacks.push(`globalThis.${name} = ${effect};`);
  }
  ts.forEachChild(node, collect);
}
collect(ast);
const code = ts.transpileModule(callbacks.join("\n"), {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  },
}).outputText;

const user = (id: string, queued = false): AgentTextMessage => ({
  id,
  kind: "text",
  role: "user",
  text: id,
  createdAt: 1,
  ...(queued ? { queued: true } : {}),
});
const answer = (text: string): AgentTextMessage => ({
  id: "answer",
  kind: "text",
  role: "agent",
  text,
  createdAt: 2,
});

function setup(agentId = "claude", strictWindowReceivers = false) {
  const initial = [user("oldest"), user("steering", true), answer("First ")];
  const store = {
    sessions: {
      chat: {
        ...BLANK,
        agentId,
        executionId: "execution",
        sessionId: "execution",
        status: "streaming",
        messages: initial,
      },
    } as Record<string, AgentSessionState>,
    patchSession(id: string, patch: Partial<AgentSessionState>) {
      this.sessions = {
        ...this.sessions,
        [id]: { ...(this.sessions[id] ?? BLANK), ...patch },
      };
    },
  };
  const requests: Array<{
    resolve: (messages: AgentMessage[]) => void;
    reject: (error: Error) => void;
  }> = [];
  const cachedRequests: Array<{ resolve(value: { messages: AgentMessage[]; leadingPrompt: AgentTextMessage | null }): void }> = [];
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const turns = [
    { id: "oldest", top: 0 },
    { id: "next-turn", top: 800 },
  ];
  const listeners = new Map<string, Set<() => void>>();
  const scrollEl = {
    scrollHeight: 1_000,
    scrollTop: 200,
    clientHeight: 400,
    isConnected: true,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () =>
      turns.map((turn) => ({
        getBoundingClientRect: () => ({ top: turn.top - scrollEl.scrollTop }),
        getAttribute: () => turn.id,
      })),
    querySelector: (selector: string) =>
      scrollEl
        .querySelectorAll()
        .find((turn) => selector.includes(`"${turn.getAttribute()}"`)) ?? null,
    addEventListener(type: string, listener: () => void) {
      const handlers = listeners.get(type) ?? new Set();
      handlers.add(listener);
      listeners.set(type, handlers);
    },
    dispatchEvent(event: Event) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) listener();
      return true;
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  const browserWindow = {
    requestAnimationFrame(callback: FrameRequestCallback): number {
      if (strictWindowReceivers && this !== browserWindow) {
        throw new TypeError("Illegal invocation");
      }
      frames.set(++frameId, callback);
      return frameId;
    },
    cancelAnimationFrame(id: number): void {
      if (strictWindowReceivers && this !== browserWindow) {
        throw new TypeError("Illegal invocation");
      }
      frames.delete(id);
    },
  };
  const context = {
    ...paging,
    isCloudWorkspace,
    chatId: "chat",
    loadingOlder: false,
    hasOlder: true,
    nearTop: true,
    surfaceActive: true,
    LOAD_OLDER_PAGE: 200,
    LOAD_THROUGH_MAX_PAGES: 100,
    checkpointJumpRef: { current: vi.fn() as ((id: string) => void) | null },
    pendingCheckpointJumpRef: { current: null as string | null },
    invalidateChatPromptIndex: vi.fn(),
    NEAR_TOP_PX: 600,
    cancelled: false,
    SETTLE_FRAMES: 4,
    olderPageRequestRef: { current: null as object | null },
    olderPageEpochRef: { current: 0 },
    olderPageFailureRef: {
      current: null as {
        epoch: number;
        cursor: string;
        executionId: AgentSessionState["executionId"];
        sessionId: AgentSessionState["sessionId"];
      } | null,
    },
    olderScrollCancelRef: { current: () => {} },
    settleEpochRef: { current: 0 },
    settleCancelRef: { current: () => {} },
    checkpointRecomputeRef: { current: vi.fn() },
    scrollEl,
    beginChatScrollNavigation, CHAT_SCROLL_NAVIGATION_EVENT,
    captureScrollAnchor,
    restoreTargetTop,
    useSessionsStore: { getState: () => store },
    ipcWindowOlderMessages: vi.fn(
      () =>
        new Promise<AgentMessage[]>((resolve, reject) =>
          requests.push({ resolve, reject }),
        ),
    ),
    ipcCachedWindowOlderMessages: vi.fn(() => new Promise(resolve => cachedRequests.push({ resolve }))),
    setLoadingOlder: vi.fn((_value: boolean) => {}),
    setHasOlder: vi.fn((_value: boolean) => {}),
    setNearTop: vi.fn((_value: boolean) => {}),
    surfaceActiveRef: { current: true },
    restoreInProgressRef: { current: false },
    window: browserWindow,
    requestAnimationFrame: browserWindow.requestAnimationFrame,
    cancelAnimationFrame: browserWindow.cancelAnimationFrame,
    console: { ...console, warn: vi.fn() },
  };
  context.setLoadingOlder.mockImplementation((value) => {
    context.loadingOlder = value;
  });
  context.setHasOlder.mockImplementation((value) => {
    context.hasOlder = value;
  });
  context.setNearTop.mockImplementation((value) => {
    context.nearTop = value;
  });
  const runtime = vm.createContext(context);
  vm.runInContext(code, runtime);
  const loadOlder = runtime.loadOlder as () => Promise<void>;
  const loadThroughCheckpoint = runtime.loadThroughCheckpoint as (id: string) => Promise<void>;
  const loadOlderMatch = runtime.loadOlderMatch as (matches: (message: AgentMessage) => boolean, isWanted: () => boolean) => Promise<boolean | null>;
  const probe = runtime.probe as () => Promise<void>;
  const autoPage = runtime.autoPage as () => void;
  const watchNearTop = runtime.watchNearTop as () => () => void;
  const managePageEpoch = runtime.managePageEpoch as () => () => void;
  const flushFrames = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  };
  return {
    context,
    store,
    requests,
    cachedRequests,
    scrollEl,
    turns,
    listeners,
    frames,
    loadOlder,
    loadThroughCheckpoint,
    loadOlderMatch,
    probe,
    autoPage,
    watchNearTop,
    managePageEpoch,
    flushFrames,
  };
}

// VM promises cross the test realm. Flush their continuations before driving
// the next render's actual auto-paging effect.
const flushPageEffects = () => new Promise<void>((resolve) => setImmediate(resolve));

describe.each(["claude", "codex", "cursor"])(
  "%s transcript paging",
  (agentId) => {
    it("keeps live output and a steering promotion when a page resolves after Stop", async () => {
      const test = setup(agentId);
      const pending = test.loadOlder();
      const streamed = answer("First complete answer");
      const promoted = { ...user("steering"), steeredTurnId: "accepting-turn" };
      const final: AgentMessage = {
        ...answer("New final answer"),
        id: "new-final",
      };
      test.store.patchSession("chat", {
        status: "ready",
        lastStopReason: "cancelled",
        messages: [user("oldest"), streamed, promoted, final],
      });
      test.requests[0].resolve([user("older")]);
      await pending;
      expect(
        test.store.sessions.chat.messages.map((message) => message.id),
      ).toEqual(["older", "oldest", "answer", "steering", "new-final"]);
      expect(test.store.sessions.chat.messages.at(-1)).toBe(final);
      expect(
        test.store.sessions.chat.messages.find(
          (message) => message.id === "answer",
        ),
      ).toBe(streamed);
      expect(
        test.store.sessions.chat.messages.find(
          (message) => message.id === "steering",
        ),
      ).toBe(promoted);
      expect(test.store.sessions.chat.lastStopReason).toBe("cancelled");
    });
  },
);

describe("transcript page ownership", () => {
  it("does not resurrect a removed session from a late page", async () => {
    const test = setup();
    const pending = test.loadOlder();
    delete test.store.sessions.chat;
    test.requests[0].resolve([user("older")]);
    await pending;
    expect(test.store.sessions.chat).toBeUndefined();
  });

  it("deduplicates against messages added while the page was pending", async () => {
    const test = setup();
    const pending = test.loadOlder();
    const current = user("overlap");
    test.store.patchSession("chat", {
      messages: [...test.store.sessions.chat.messages, current],
    });
    test.requests[0].resolve([
      user("older"),
      { ...current, text: "stale overlap" },
    ]);
    await pending;
    expect(
      test.store.sessions.chat.messages.filter(
        (message) => message.id === "overlap",
      ),
    ).toEqual([current]);
  });

  it("retains terminal tool results, retractions and a removed queued row", async () => {
    const test = setup();
    const started: AgentToolMessage = {
      id: "tool",
      kind: "tool",
      toolCallId: "tool",
      title: "Synthetic tool",
      toolKind: "other",
      status: "in_progress",
      createdAt: 1,
      updatedAt: 1,
    };
    test.store.patchSession("chat", {
      messages: [...test.store.sessions.chat.messages, started],
    });
    const pending = test.loadOlder();
    const completed: AgentToolMessage = {
      ...started,
      status: "failed",
      rawOutput: "Synthetic failure",
    };
    const withdrawn = { ...answer(""), retracted: true as const };
    test.store.patchSession("chat", {
      messages: [user("oldest"), withdrawn, completed],
    });
    test.requests[0].resolve([user("older")]);
    await pending;
    expect(test.store.sessions.chat.messages).toEqual([
      user("older"),
      user("oldest"),
      withdrawn,
      completed,
    ]);
    expect(test.store.sessions.chat.messages.at(-1)).toBe(completed);
  });

  it.each([
    { executionId: "replacement", sessionId: "replacement" },
    { transcriptState: "cold" as const, messages: [] },
    { messages: [user("new-cursor")] },
  ])(
    "rejects a page after its execution, residency or cursor changes: %j",
    async (patch) => {
      const test = setup();
      const pending = test.loadOlder();
      test.store.patchSession("chat", patch);
      const current = test.store.sessions.chat;
      test.requests[0].resolve([user("older")]);
      await pending;
      expect(test.store.sessions.chat).toBe(current);
      expect(test.context.setHasOlder).not.toHaveBeenCalled();
    },
  );

  it("does not clear a replacement request when a retired read finishes", async () => {
    const test = setup();
    const pending = test.loadOlder();
    const replacement = {};
    test.context.olderPageEpochRef.current++;
    test.context.olderPageRequestRef.current = replacement;
    test.context.setLoadingOlder.mockClear();
    test.requests[0].resolve([user("older")]);
    await pending;
    expect(test.context.olderPageRequestRef.current).toBe(replacement);
    expect(test.context.setLoadingOlder).not.toHaveBeenCalled();
    expect(test.store.sessions.chat.messages[0].id).toBe("oldest");
  });

  it("keeps a hidden surface inert when its page arrives", async () => {
    const test = setup();
    const pending = test.loadOlder();
    const current = test.store.sessions.chat;
    test.context.surfaceActiveRef.current = false;
    test.requests[0].resolve([user("older")]);
    await pending;
    expect(test.store.sessions.chat).toBe(current);
    expect(test.frames.size).toBe(0);
  });

  it("ignores a probe whose paging cursor was replaced", async () => {
    const test = setup();
    const pending = test.probe();
    test.store.patchSession("chat", { messages: [user("replacement")] });
    test.requests[0].resolve([user("older")]);
    await pending;
    expect(test.context.setHasOlder).not.toHaveBeenCalled();
  });

  it("deduplicates a probe against the current tail", async () => {
    const test = setup();
    const pending = test.probe();
    test.store.patchSession("chat", {
      messages: [...test.store.sessions.chat.messages, user("overlap")],
    });
    test.requests[0].resolve([user("overlap")]);
    await pending;
    expect(test.context.setHasOlder).toHaveBeenLastCalledWith(false);
  });

  it("allows only one older read before React publishes loading state", async () => {
    const test = setup();
    const first = test.loadOlder();
    const duplicate = test.loadOlder();
    expect(test.requests).toHaveLength(1);
    test.requests[0].resolve([]);
    await Promise.all([first, duplicate]);
  });

  it("keeps the page locked until its viewport correction settles", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    const duplicate = test.loadOlder();
    expect(test.requests).toHaveLength(1);
    test.turns.forEach((turn) => {
      turn.top += 700;
    });
    test.scrollEl.scrollHeight += 700;
    for (let frame = 0; frame < 5; frame++) test.flushFrames();
    expect(test.context.olderPageRequestRef.current).toBeNull();
    expect(test.context.setLoadingOlder).toHaveBeenLastCalledWith(false);
    expect(test.context.setNearTop).toHaveBeenLastCalledWith(false);
    await duplicate;
  });
});

describe("transcript page failures", () => {
  it("preserves the Window receiver for native frame request and cancellation", async () => {
    const test = setup("claude", true);
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    expect(test.context.console.warn).not.toHaveBeenCalled();
    expect(test.store.sessions.chat.messages[0].id).toBe("older");
    expect(test.frames.size).toBe(1);
    test.scrollEl.dispatchEvent(new Event("wheel"));
    expect(test.frames.size).toBe(0);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });

  it("stops automatic retries and duplicate warnings after an older-page failure", async () => {
    const test = setup();
    const current = test.store.sessions.chat;
    test.autoPage();
    test.requests[0].reject(new TypeError("Illegal invocation"));
    await flushPageEffects();
    for (let render = 0; render < 25; render++) {
      const previousReads = test.requests.length;
      test.autoPage();
      if (test.requests.length > previousReads) {
        test.requests.at(-1)!.reject(new TypeError("Illegal invocation"));
      }
      await flushPageEffects();
    }
    expect(test.requests).toHaveLength(1);
    expect(test.context.console.warn).toHaveBeenCalledTimes(1);
    expect(test.context.loadingOlder).toBe(false);
    expect(test.context.olderPageRequestRef.current).toBeNull();
    expect(test.store.sessions.chat).toBe(current);
  });

  it("keeps a failed cursor blocked through live appends and near-top scrolls", async () => {
    const test = setup();
    const unwatch = test.watchNearTop();
    const pending = test.loadOlder();
    test.requests[0].reject(new Error("History read unavailable"));
    await pending;
    test.store.patchSession("chat", {
      messages: [...test.store.sessions.chat.messages, user("live-tail")],
    });
    test.scrollEl.scrollTop = 100;
    test.scrollEl.dispatchEvent(new Event("scroll"));
    test.autoPage();
    expect(test.requests).toHaveLength(1);
    unwatch();
  });

  it("rearms a failed page when the reader leaves and returns to the near-top band", async () => {
    const test = setup();
    const unwatch = test.watchNearTop();
    const pending = test.loadOlder();
    test.requests[0].reject(new Error("History read unavailable"));
    await pending;
    test.scrollEl.scrollTop = 800;
    test.scrollEl.dispatchEvent(new Event("scroll"));
    test.autoPage();
    expect(test.requests).toHaveLength(1);
    test.scrollEl.scrollTop = 100;
    test.scrollEl.dispatchEvent(new Event("scroll"));
    test.autoPage();
    expect(test.requests).toHaveLength(2);
    test.requests[1].resolve([]);
    await flushPageEffects();
    expect(test.context.hasOlder).toBe(false);
    unwatch();
  });

  it("allows a different oldest cursor after a failed read", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.requests[0].reject(new Error("History read unavailable"));
    await pending;
    test.store.patchSession("chat", { messages: [user("new-cursor")] });
    test.autoPage();
    expect(test.requests).toHaveLength(2);
    expect(test.context.ipcWindowOlderMessages).toHaveBeenLastCalledWith(
      "chat", 200, "new-cursor",
    );
    test.requests[1].resolve([]);
    await flushPageEffects();
  });

  it("rearms the same cursor only in a new surface epoch", async () => {
    const test = setup();
    const retire = test.managePageEpoch();
    const pending = test.loadOlder();
    test.requests[0].reject(new Error("History read unavailable"));
    await pending;
    retire();
    test.managePageEpoch();
    test.autoPage();
    expect(test.requests).toHaveLength(2);
    test.requests[1].resolve([]);
    await flushPageEffects();
  });

  it("does not warn or block a replacement owner when its retired read rejects", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.context.olderPageEpochRef.current++;
    test.context.olderPageRequestRef.current = null;
    test.context.loadingOlder = false;
    test.store.patchSession("chat", {
      executionId: "replacement", sessionId: "replacement",
    });
    test.requests[0].reject(new Error("Retired history read"));
    await pending;
    expect(test.context.console.warn).not.toHaveBeenCalled();
    test.autoPage();
    expect(test.requests).toHaveLength(2);
    test.requests[1].resolve([]);
    await flushPageEffects();
  });
});

describe("transcript page scroll restoration", () => {
  it("keeps the same checkpoint offset when tail growth races the prepend", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    test.turns.forEach((turn) => {
      turn.top += 300;
    });
    test.scrollEl.scrollHeight += 300 + 200; // prepend plus unrelated tail growth
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(500);
  });

  it("lets a user gesture cancel the pending page correction", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    test.turns.forEach((turn) => {
      turn.top += 300;
    });
    test.scrollEl.scrollHeight += 300;
    for (const listener of test.listeners.get("wheel") ?? []) listener();
    test.scrollEl.scrollTop = 250;
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(250);
    expect(test.frames.size).toBe(0);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });

  it("captures the current reader position after the delayed read", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.scrollEl.scrollTop = 350;
    test.requests[0].resolve([user("older")]);
    await pending;
    test.turns.forEach((turn) => {
      turn.top += 300;
    });
    test.scrollEl.scrollHeight += 300;
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(650);
  });

  it("anchors a partial leading turn to the next complete checkpoint", async () => {
    const test = setup();
    test.turns.shift();
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    test.turns.forEach((turn) => {
      turn.top += 300;
    });
    test.scrollEl.scrollHeight += 500;
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(500);
  });

  it("does not compensate twice after browser scroll anchoring", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    test.turns.forEach((turn) => {
      turn.top += 300;
    });
    test.scrollEl.scrollHeight += 300;
    test.scrollEl.scrollTop += 300;
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(500);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });

  it("releases correction frames when the reader takes over during settling", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    test.turns.forEach((turn) => {
      turn.top += 300;
    });
    test.flushFrames();
    expect(test.context.restoreInProgressRef.current).toBe(true);
    for (const listener of test.listeners.get("wheel") ?? []) listener();
    test.scrollEl.scrollTop = 550;
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(550);
    expect(test.frames.size).toBe(0);
    expect(test.context.restoreInProgressRef.current).toBe(false);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });

  it("skips raw height compensation when an unanchored tail changes", async () => {
    const test = setup();
    test.turns.length = 0;
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    test.store.patchSession("chat", {
      messages: [...test.store.sessions.chat.messages, answer("New tail")],
    });
    test.scrollEl.scrollHeight += 500;
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(200);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });

  it("drops a pending correction after another programmatic restore", async () => {
    const test = setup();
    const pending = test.loadOlder();
    test.requests[0].resolve([user("older")]);
    await pending;
    test.context.settleEpochRef.current++;
    test.turns.forEach((turn) => {
      turn.top += 300;
    });
    test.flushFrames();
    expect(test.scrollEl.scrollTop).toBe(200);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });
});


describe("offline paging of provisional cloud transcripts", () => {
  const cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const cloudCache = { owner: '["https://api.example.test","viewer-a"]', epoch: 3, revision: 7 };
  const cached = (slot: AgentSessionState): AgentSessionState => ({ ...slot, cwd, transcriptState: "loading",
    transcriptPresentation: { source: "cache", cloudCache } });

  it("keeps successive cached pages provisional through the real session store and restores the scroll anchor", async () => {
    const h = setup();
    const chatId = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:cached-paging";
    h.context.chatId = chatId;
    h.context.useSessionsStore.getState = () => useSessionsStore.getState();
    useSessionsStore.getState().setSession(chatId, cached({ ...BLANK, messages: [user("oldest")], transcriptDirty: true }));
    const initial = useSessionsStore.getState().sessions[chatId];
    try {
      const first = h.loadOlder();
      h.cachedRequests[0].resolve({ messages: [user("older")], leadingPrompt: null });
      await first;
      const current = useSessionsStore.getState().sessions[chatId];
      expect(current.transcriptState).toBe("loading");
      expect(current.transcriptPresentation).toBe(initial.transcriptPresentation);
      expect(current.transcriptDirty).toBe(true);
      expect(current.messages.at(-1)).toBe(initial.messages[0]);
      h.turns.forEach(turn => { turn.top += 300; });
      for (let frame = 0; frame < 6; frame++) h.flushFrames();
      expect(h.scrollEl.scrollTop).toBe(500);
      expect(h.context.olderPageRequestRef.current).toBeNull();
      const second = h.loadOlder();
      expect(h.cachedRequests).toHaveLength(2);
      h.cachedRequests[1].resolve({ messages: [user("earliest")], leadingPrompt: null });
      await second;
      const complete = useSessionsStore.getState().sessions[chatId];
      expect(complete.messages.map(row => row.id)).toEqual(["earliest", "older", "oldest"]);
      expect(complete.transcriptState).toBe("loading");
      expect(complete.transcriptPresentation).toBe(initial.transcriptPresentation);
      expect(h.context.ipcWindowOlderMessages).not.toHaveBeenCalled();
    } finally { useSessionsStore.getState().removeSession(chatId); }
  });

  it("prepends an offline page and its leading prompt without granting transcript authority", async () => {
    const h = setup();
    h.store.sessions.chat = cached(h.store.sessions.chat);
    const slot = h.store.sessions.chat;
    const loading = h.loadOlder();
    expect(h.context.ipcCachedWindowOlderMessages).toHaveBeenCalledWith("chat", 200, "oldest", cloudCache);
    expect(h.context.ipcWindowOlderMessages).not.toHaveBeenCalled();
    const opening = user("opening"), older = { ...answer("Earlier answer"), id: "older" };
    h.cachedRequests[0].resolve({ messages: [older], leadingPrompt: opening });
    await loading;
    expect(h.store.sessions.chat.messages).toEqual([older, ...slot.messages]);
    expect(h.store.sessions.chat.leadingPrompt).toEqual(opening);
    expect(h.store.sessions.chat.transcriptState).toBe("loading");
    expect(h.store.sessions.chat.transcriptPresentation).toBe(slot.transcriptPresentation);
  });

  it("probes cached ranges only and ignores a response from another cache revision", async () => {
    const h = setup();
    h.store.sessions.chat = cached(h.store.sessions.chat);
    const probing = h.probe();
    expect(h.context.ipcCachedWindowOlderMessages).toHaveBeenCalledWith("chat", 1, "oldest", cloudCache);
    h.store.sessions.chat = { ...h.store.sessions.chat, transcriptPresentation: { source: "cache", cloudCache: { ...cloudCache, revision: 8 } } };
    h.cachedRequests[0].resolve({ messages: [], leadingPrompt: null });
    await probing;
    expect(h.context.ipcWindowOlderMessages).not.toHaveBeenCalled();
    expect(h.context.setHasOlder).not.toHaveBeenCalled();
  });

  it("requires matching account, native lifetime, revision, workspace and provisional state", () => {
    const slot = cached(setup().store.sessions.chat);
    expect(paging.canApplyHistoryPage(slot, { ...slot })).toBe(true);
    for (const change of [{ owner: "other" }, { epoch: 4 }, { revision: 8 }])
      expect(paging.canApplyHistoryPage(slot, { ...slot, transcriptPresentation: { source: "cache", cloudCache: { ...cloudCache, ...change } } })).toBe(false);
    expect(paging.canApplyHistoryPage(slot, { ...slot, cwd: cwd + "x" })).toBe(false);
    expect(paging.canApplyHistoryPage(slot, { ...slot, transcriptState: "resident" })).toBe(false);
    const local = { ...slot, cwd: "/fixture/local" };
    expect(paging.canApplyHistoryPage(local, local)).toBe(false);
  });
});

describe("loading history through an indexed prompt", () => {
  const page = (prefix: string, size = 200, user = -1) =>
    Array.from({ length: size }, (_, i): AgentMessage => i === user ? { ...answer(""), id: `${prefix}${i}`, role: "user" } as AgentTextMessage
      : { ...answer(`${prefix}${i}`), id: `${prefix}${i}` });

  it("pages in up to the prompt, publishes once and leaves the jump for its render", async () => {
    const test = setup();
    const before = test.store.sessions.chat.messages;
    const pending = test.loadThroughCheckpoint("p2-5");
    expect(test.context.setLoadingOlder).toHaveBeenLastCalledWith(true);
    // The request lock keeps auto-paging out while the walk runs.
    await test.loadOlder();
    expect(test.requests).toHaveLength(1);
    test.requests[0].resolve(page("p1-"));
    await flushPageEffects();
    expect(test.context.ipcWindowOlderMessages).toHaveBeenLastCalledWith("chat", 200, "p1-0");
    test.requests[1].resolve(page("p2-", 200, 5));
    await pending;
    expect(test.requests).toHaveLength(2);
    const messages = test.store.sessions.chat.messages;
    expect(messages.slice(0, 2).map((m) => m.id)).toEqual(["p2-0", "p2-1"]);
    expect(messages).toHaveLength(400 + before.length);
    expect(messages.slice(400)).toEqual(before);
    expect(test.store.sessions.chat.historyExpanded).toBe(true);
    expect(test.context.pendingCheckpointJumpRef.current).toBe("p2-5");
    expect(test.context.setLoadingOlder).toHaveBeenLastCalledWith(false);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });

  it("publishes nothing when the surface retires during the walk", async () => {
    const test = setup();
    const before = test.store.sessions.chat;
    const pending = test.loadThroughCheckpoint("far");
    test.context.olderPageEpochRef.current += 1;
    test.requests[0].resolve(page("p1-"));
    await pending;
    expect(test.requests).toHaveLength(1);
    expect(test.store.sessions.chat).toBe(before);
    expect(test.context.pendingCheckpointJumpRef.current).toBeNull();
  });

  it("re-reads the index when history ends without the prompt", async () => {
    const test = setup();
    const before = test.store.sessions.chat;
    const pending = test.loadThroughCheckpoint("edited-away");
    test.requests[0].resolve(page("p1-", 20));
    await pending;
    expect(test.store.sessions.chat).toBe(before);
    expect(test.context.invalidateChatPromptIndex).toHaveBeenCalledExactlyOnceWith("chat");
    // The short page was not published, so scrolling up must still reach it.
    expect(test.context.setHasOlder).not.toHaveBeenCalledWith(false);
  });

  it("reads a provisional cloud copy's older pages from its cache and keeps its provenance", async () => {
    const test = setup();
    const cloudCache = { owner: '["https://api.example.test","viewer-a"]', epoch: 3, revision: 7 };
    test.store.sessions.chat = { ...test.store.sessions.chat, cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      transcriptState: "loading", transcriptPresentation: { source: "cache", cloudCache } };
    const pending = test.loadThroughCheckpoint("c3");
    await flushPageEffects();
    expect(test.context.ipcWindowOlderMessages).not.toHaveBeenCalled();
    test.cachedRequests[0].resolve({ messages: page("c", 200, 3), leadingPrompt: null });
    await pending;
    expect(test.store.sessions.chat.transcriptState).toBe("loading");
    expect(test.store.sessions.chat.messages[3].id).toBe("c3");
  });

  it("reads back to the nearest page with a match for find, and leaves no jump behind", async () => {
    const test = setup();
    const pending = test.loadOlderMatch((message) => message.id === "p2-7", () => true);
    test.requests[0].resolve(page("p1-"));
    await flushPageEffects();
    test.requests[1].resolve(page("p2-"));
    expect(await pending).toBe(true);
    expect(test.store.sessions.chat.messages[0].id).toBe("p2-0");
    expect(test.context.pendingCheckpointJumpRef.current).toBeNull();
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });

  it("publishes nothing when history holds no match, and keeps it reachable", async () => {
    const test = setup();
    const before = test.store.sessions.chat;
    const pending = test.loadOlderMatch(() => false, () => true);
    test.requests[0].resolve(page("p1-", 20));
    expect(await pending).toBe(false);
    expect(test.store.sessions.chat).toBe(before);
    expect(test.context.setHasOlder).not.toHaveBeenCalledWith(false);
    expect(test.context.invalidateChatPromptIndex).not.toHaveBeenCalled();
  });

  it("drops a read once the search moved on", async () => {
    const test = setup();
    const before = test.store.sessions.chat;
    let wanted = true;
    const pending = test.loadOlderMatch(() => true, () => wanted);
    wanted = false;
    test.requests[0].resolve(page("p1-"));
    expect(await pending).toBeNull();
    expect(test.store.sessions.chat).toBe(before);
    expect(test.context.olderPageRequestRef.current).toBeNull();
  });
});
