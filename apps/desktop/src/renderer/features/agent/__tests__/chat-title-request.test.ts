import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  url: "https://api.example.test",
  localDevelopment: false,
  chats: [{ id: "chat-1", title: "Untitled", folder: "/repo", createdAt: 1 }],
  session: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock("../../auth/auth-store", () => ({
  getSession: state.session,
  onAuthStateChange: state.subscribe,
}));
vi.mock("../../team/control-plane", () => ({
  get CONTROL_PLANE_URL() {
    return state.url;
  },
}));
vi.mock("../../../platform/runtime", async (original) => ({
  ...(await original<object>()),
  isLocalDevelopment: () => state.localDevelopment,
}));
vi.mock("../../../state/workspace-store", () => ({
  useWorkspaceStore: { getState: () => ({ chats: state.chats }) },
}));
const session = {
  access_token: "synthetic-session-token",
  user: { sub: "account-1", provider: "workos" },
};
const args = () => ({
  chatId: "chat-1",
  messageId: "message-1",
  prompt: "Fix the login redirect bug",
  expectedTitle: "Untitled",
  dispatch: vi.fn(),
});
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.resetModules();
  state.url = "https://api.example.test";
  state.localDevelopment = false;
  state.chats = [
    { id: "chat-1", title: "Untitled", folder: "/repo", createdAt: 1 },
  ];
  state.session.mockReset().mockResolvedValue(session);
  state.subscribe.mockReset().mockImplementation(() => vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ title: "Fix login redirect bug" })),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("background chat title requests", () => {
  it("sends only the compact first message with app auth and renames with CAS", async () => {
    const { requestAiChatTitle } = await import("../chat-title");
    const input = {
      ...args(),
      prompt: "a".repeat(400) + "private-middle" + "z".repeat(100),
    };
    expect(requestAiChatTitle(input)).toBe(true);
    expect(input.dispatch).not.toHaveBeenCalled();
    await settled();
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe("https://api.example.test/v1/chat-titles");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer synthetic-session-token",
    });
    expect(JSON.parse(init?.body as string)).toEqual({
      chatId: "chat-1",
      messageId: "message-1",
      prompt: "a".repeat(400) + "z".repeat(100),
    });
    expect(input.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "UPDATE_CHAT_TITLE_IF",
      id: "chat-1",
      title: "Fix login redirect bug",
      expectedTitle: "Untitled",
    });
  });
  it("deduplicates concurrent renders and later remounts", async () => {
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    requestAiChatTitle(input);
    requestAiChatTitle(input);
    await settled();
    requestAiChatTitle(input);
    await settled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(input.dispatch).toHaveBeenCalledOnce();
  });
  it("does not consume the title attempt before an auth session is available", async () => {
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    state.session.mockResolvedValue(null);
    requestAiChatTitle(input);
    await settled();
    expect(fetch).not.toHaveBeenCalled();

    state.session.mockResolvedValue(session);
    requestAiChatTitle(input);
    await settled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(input.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Fix login redirect bug" }),
    );
  });
  it("starts naming when sign-in becomes available without remounting the chat", async () => {
    const { startChatTitleRequest } = await import("../chat-title");
    const input = args();
    state.session.mockResolvedValue(null);
    const stop = startChatTitleRequest(input);
    await settled();
    expect(fetch).not.toHaveBeenCalled();

    state.session.mockResolvedValue(session);
    const onSignIn = state.subscribe.mock.calls[0]![0];
    onSignIn(session);
    onSignIn(session);
    await settled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(input.dispatch).toHaveBeenCalledOnce();
    stop();
    expect(state.subscribe.mock.results[0]!.value).toHaveBeenCalledOnce();
  });
  it("stops waiting for sign-in when the chat effect becomes inactive", async () => {
    const { startChatTitleRequest } = await import("../chat-title");
    state.session.mockResolvedValue(null);
    const stop = startChatTitleRequest(args());
    await settled();
    stop();
    state.session.mockResolvedValue(session);
    state.subscribe.mock.calls[0]![0](session);
    await settled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([null, session])(
    "handles sign-in while the initial session lookup is pending (%#)",
    async (staleSession) => {
      let release!: (value: typeof session | null) => void;
      state.session.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const { startChatTitleRequest } = await import("../chat-title");
      const input = args();
      const stop = startChatTitleRequest(input);
      state.subscribe.mock.calls[0]![0](session);
      await settled();
      expect(fetch).toHaveBeenCalledOnce();
      release(staleSession);
      await settled();
      expect(fetch).toHaveBeenCalledOnce();
      expect(input.dispatch).toHaveBeenCalledOnce();
      stop();
    },
  );
  it.each([
    "renamed",
    "deleted",
    "replaced",
    "moved",
    "signed-out",
    "account-changed",
  ])("ignores a stale response when %s", async (change) => {
    let resolve!: (value: Response) => void;
    vi.mocked(fetch).mockReturnValue(
      new Promise<Response>((r) => {
        resolve = r;
      }),
    );
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    requestAiChatTitle(input);
    await settled();
    if (change === "renamed") state.chats[0]!.title = "My custom title";
    if (change === "deleted") state.chats = [];
    if (change === "replaced") state.chats[0]!.createdAt = 2;
    if (change === "moved") state.chats[0]!.folder = "/different-owner";
    if (change === "signed-out") state.session.mockResolvedValue(null);
    if (change === "account-changed")
      state.session.mockResolvedValue({
        ...session,
        user: { ...session.user, sub: "account-2" },
      });
    resolve(Response.json({ title: "Fix login redirect bug" }));
    await settled();
    expect(input.dispatch).not.toHaveBeenCalled();
  });
  it("keeps different chats independent", async () => {
    state.chats.push({ ...state.chats[0]!, id: "chat-2" });
    const { requestAiChatTitle } = await import("../chat-title");
    const first = args(),
      second = { ...args(), chatId: "chat-2" };
    requestAiChatTitle(first);
    requestAiChatTitle(second);
    await settled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(first.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: "chat-1" }),
    );
    expect(second.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: "chat-2" }),
    );
  });
  it("waits for a fresh sign-in after HTTP 401 instead of retrying or guessing", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("private error", { status: 401 }));
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    requestAiChatTitle(input);
    await settled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(input.dispatch).not.toHaveBeenCalled();
    // The attempt is not spent: a later sign-in names the chat.
    vi.mocked(fetch).mockResolvedValue(Response.json({ title: "Fix login redirect bug" }));
    requestAiChatTitle(input, true);
    await settled();
    expect(input.dispatch).toHaveBeenCalledOnce();
  });

  const failures: Array<[string, () => void]> = [
    ["HTTP 429", () => vi.mocked(fetch).mockResolvedValue(new Response("busy", { status: 429 }))],
    ["HTTP 503", () => vi.mocked(fetch).mockResolvedValue(new Response("down", { status: 503 }))],
    ["a network error", () => vi.mocked(fetch).mockRejectedValue(new Error("private network detail"))],
    ["a null title", () => vi.mocked(fetch).mockResolvedValue(Response.json({ title: null }))],
    ["an unusable title", () => vi.mocked(fetch).mockResolvedValue(Response.json({ title: "Two words" }))],
  ];
  it.each(failures)("asks once more after %s, then titles the chat from its prompt, all within seconds", async (_label, fail) => {
    vi.useFakeTimers();
    try {
      fail();
      const { requestAiChatTitle } = await import("../chat-title");
      const input = args();
      requestAiChatTitle(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(input.dispatch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      // It asks again rather than reading a cached failure.
      const ids = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(init!.body as string).messageId);
      expect(new Set(ids).size).toBe(2);
      expect(input.dispatch).toHaveBeenCalledExactlyOnceWith({
        type: "UPDATE_CHAT_TITLE_IF",
        id: "chat-1",
        title: "Fix the login redirect bug",
        expectedTitle: "Untitled",
      });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a chat from its prompt at once when the service refuses it outright", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("bad", { status: 400 }));
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    requestAiChatTitle(input);
    await settled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(input.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Fix the login redirect bug" }));
  });

  it("succeeds on a retry without the fallback", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetch)
        .mockResolvedValueOnce(new Response("busy", { status: 429 }))
        .mockResolvedValue(Response.json({ title: "Fix login redirect bug" }));
      const { requestAiChatTitle } = await import("../chat-title");
      const input = args();
      requestAiChatTitle(input);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(input.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Fix login redirect bug" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying when the user renames the chat meanwhile", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetch).mockResolvedValue(new Response("busy", { status: 429 }));
      const { requestAiChatTitle } = await import("../chat-title");
      const input = args();
      requestAiChatTitle(input);
      await vi.advanceTimersByTimeAsync(0);
      state.chats[0]!.title = "My own name";
      await vi.advanceTimersByTimeAsync(80_000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(input.dispatch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("makes no request while signed out, blank, or already renamed", async () => {
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    expect(requestAiChatTitle({ ...input, prompt: "  " })).toBe(false);
    state.chats[0]!.title = "Manual title";
    expect(requestAiChatTitle(input)).toBe(false);
    state.chats[0]!.title = "Untitled";
    state.session.mockResolvedValue(null);
    requestAiChatTitle(input);
    await settled();
    expect(fetch).not.toHaveBeenCalled();
    expect(input.dispatch).not.toHaveBeenCalled();
  });
  it.each([
    ["no title service is configured", () => { state.url = ""; }],
    ["the app is Zeros Local", () => { state.localDevelopment = true; }],
  ])("names the chat from its prompt, without a request, when %s", async (_label, setUp) => {
    setUp();
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    // No paid request was made, so the backfill's request budget is untouched.
    expect(requestAiChatTitle(input)).toBe(false);
    expect(input.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "UPDATE_CHAT_TITLE_IF",
      id: "chat-1",
      title: "Fix the login redirect bug",
      expectedTitle: "Untitled",
    });
    await settled();
    expect(state.session).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("leaves a renamed or blank chat alone when there is no title service", async () => {
    state.localDevelopment = true;
    const { requestAiChatTitle } = await import("../chat-title");
    const input = args();
    expect(requestAiChatTitle({ ...input, prompt: "  " })).toBe(false);
    expect(requestAiChatTitle({ ...input, prompt: "```" })).toBe(false);
    state.chats[0]!.title = "Manual title";
    expect(requestAiChatTitle(input)).toBe(false);
    expect(input.dispatch).not.toHaveBeenCalled();
  });
});
