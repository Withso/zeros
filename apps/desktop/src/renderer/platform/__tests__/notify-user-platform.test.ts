import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../../state/projects-store";

const ws = "11111111-1111-4111-8111-111111111111", org = "22222222-2222-4222-8222-222222222222";
const state = vi.hoisted(() => ({ invokes: [] as Array<{ cmd: string; args?: unknown }>, listeners: new Map<string, (value: unknown) => void>(),
  docs: [] as Array<{ id: string; organizationId: string; name?: string; title?: string | null; number?: number }>, workspaces: [] as unknown[], projects: [] as Project[], refreshed: 0, toasts: [] as string[], said: [] as string[], waiting: [] as string[], pendingOpen: null as unknown, open: vi.fn(), agentShown: true as boolean | Promise<boolean> }));
vi.mock("../runtime", async original => ({ ...await original<typeof import("../runtime")>(), isElectron: () => true,
  nativeInvoke: async (cmd: string, args?: unknown) => {
    state.invokes.push({ cmd, args });
    if (cmd === "notify_user_take_open") return state.pendingOpen;
    if (cmd === "notify_user_take_toasts") return state.waiting.splice(0);
    return cmd !== "notify_user_agent" || state.agentShown;
  },
  nativeListen: async (name: string, listener: (value: unknown) => void) => { state.listeners.set(name, listener); return () => { state.listeners.delete(name); }; } }));
vi.mock("../../state/cloud-workspace-catalog", async (original) => ({
  ...await original<typeof import("../../state/cloud-workspace-catalog")>(),
  cloudWorkspaceDocumentById: (id: string) => state.docs.find(doc => doc.id === id),
  getCloudWorkspaceRows: () => state.workspaces,
  refreshCloudWorkspaceCatalog: async () => { state.refreshed++; },
}));
vi.mock("../../shared/ui/primitives/elements", () => ({ toast: Object.assign((text: string) => { state.said.push(text); }, { error: (text: string) => { state.toasts.push(text); } }) }));
vi.mock("../../state/use-projects", async original => ({
  ...await original<typeof import("../../state/use-projects")>(),
  peekLiveWorkspaceUnion: () => state.workspaces,
}));
vi.mock("../../state/projects-store", async original => ({
  ...await original<typeof import("../../state/projects-store")>(),
  loadProjects: () => state.projects,
}));
vi.mock("../local-links", () => ({ openLocalLink: state.open, resolveLocalLinkScheme: async () => "zeros" }));
vi.mock("../team-sharing-state", () => ({ myUserId: () => "my-user" }));
import { chatUnread, registerChatInView, resetChatUnreadForTests, setChatsInView } from "../../features/agent/chat-unread";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { cloudScopedId } from "../bridge/cloud-workspace-key";
import { useWorkspaceStore } from "../../state/workspace-store";
import { isNamedChatTitle } from "../../shared/lib/workspace-name";
import { notifyUserBody } from "../../../../shared/notify-user";
import { backgroundChatToast, noteAttention, openNotifiedChat, registerReadableChat, setWorkspaceInView, startNotifyUser } from "../notify-user";

const update = { sessionUpdate: "attention", notificationId: "0f0e0d0c-0b0a-4908-8706-050403020100", kind: "review", title: "Ready for review", message: "Done." };
const scoped = (chatId: string) => cloudScopedId({ organizationId: org, workspaceId: ws }, chatId);
beforeEach(() => { state.invokes = []; state.listeners.clear(); state.docs = []; state.workspaces = []; state.projects = []; state.refreshed = 0; state.toasts = []; state.said = []; state.waiting = []; state.pendingOpen = null; state.agentShown = true; state.open.mockClear(); resetChatUnreadForTests(); });

describe("NotifyUser in the renderer", () => {
  it.each([
    [null, "Untitled"],
    ["  Named workspace  ", "Named workspace"],
    [undefined, "branch-slug"],
  ] as const)("uses the Cloud workspace label for attention notifications with title %j", (title, workspaceName) => {
    state.docs = [{ id: ws, organizationId: org, name: "branch-slug", title }];
    noteAttention(scoped(workspaceName), update);
    expect(state.invokes[0]).toMatchObject({ cmd: "notify_user_attention", args: { workspaceName } });
  });
  it.each(["", " ", "Untitled", "New chat", " New chat ", "Fix login", "untitled"])("names chat %j in a notification exactly when the app calls it named", title => {
    expect(notifyUserBody("Agent finished", title) !== "Agent finished").toBe(isNamedChatTitle(title));
  });
  it("names the chat for Local and cloud notifications and leaves an untitled chat unnamed", () => {
    const real = useWorkspaceStore.getState();
    const getState = vi.spyOn(useWorkspaceStore, "getState").mockReturnValue({ ...real, chats: [
      { id: "local-titled", folder: "/repo", title: "Fix login" },
      { id: scoped("cloud-titled"), folder: `cloud://${org}/${ws}`, title: "Ship docs" },
      { id: "local-untitled", folder: "/repo", title: "  " },
    ] } as never);
    const store = useSessionsStore.getState();
    const stop = startNotifyUser();
    try {
      state.docs = [{ id: ws, organizationId: org, name: "branch-slug", title: "Cloud workspace" }];
      noteAttention(scoped("cloud-titled"), update);
      expect(state.invokes.find(call => call.cmd === "notify_user_attention")?.args).toMatchObject({ chatTitle: "Ship docs" });
      for (const id of ["local-titled", "local-untitled"]) {
        store.patchSession(id, { cwd: "/repo", status: "streaming" });
        store.patchSession(id, { pendingPermission: { permissionId: `${id}-p`, request: {} } as never });
      }
      const sent = state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args);
      expect(sent).toEqual([
        expect.objectContaining({ chatId: "local-titled", chatTitle: "Fix login" }),
        expect.not.objectContaining({ chatTitle: expect.anything() }),
      ]);
    } finally {
      stop();
      getState.mockRestore();
    }
  });
  it("leaves alerts for a chat on another computer to main, and opens one that was clicked", async () => {
    const id = "remote:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:33333333-3333-4333-8333-333333333333";
    const store = useSessionsStore.getState(), stop = startNotifyUser();
    try {
      store.patchSession(id, { cwd: "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", status: "streaming" });
      store.patchSession(id, { pendingPermission: { permissionId: "p", request: {} } as never });
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent")).toEqual([]);
      await openNotifiedChat({ chatId: id });
      expect(state.open).toHaveBeenLastCalledWith({ kind: "remote", destination: id });
    } finally { stop(); }
  });
  it("names the workspace of an off-screen chat in its toast and opens that chat, for Local and cloud", async () => {
    const store = useSessionsStore.getState();
    state.workspaces = [{ path: "/fixture/app", id: "app", branch: "zeros/app", title: "App work" }];
    store.patchSession("toast-local", { cwd: "/fixture/app" });
    const local = backgroundChatToast("toast-local", { description: "disk full" });
    expect(local).toMatchObject({ description: "App work · disk full", action: { label: "Open" } });
    local.action!.onClick();
    await vi.waitFor(() => expect(state.open).toHaveBeenCalledWith({ scheme: "zeros", kind: "chat", id: "toast-local", source: "notification" }));

    state.docs = [{ id: ws, organizationId: org, name: "branch-slug", title: "Cloud work" }];
    const cloud = backgroundChatToast(scoped("toast-cloud"), {});
    expect(cloud.description).toBe("Cloud work");
    cloud.action!.onClick();
    await vi.waitFor(() => expect(state.open).toHaveBeenLastCalledWith({ scheme: "zeros", kind: "cloud-workspace", organizationId: org, workspaceId: ws, chatId: "toast-cloud" }));

    // Retry keeps the one action slot; the workspace is still named.
    const retry = { label: "Retry", onClick: vi.fn() };
    expect(backgroundChatToast("toast-local", { description: "x", action: retry })).toEqual({ description: "App work · x", action: retry });
    // A chat on screen keeps its toast as it is.
    setChatsInView(["toast-local"]);
    expect(backgroundChatToast("toast-local", { description: "x" })).toEqual({ description: "x" });
    setChatsInView([]);
  });
  it("uses the rendered branch label for a legacy Cloud sidebar row", () => {
    state.workspaces = [{ id: `cloud://${org}/${ws}`, branch: "zeros/visible", placement: "cloud" }];
    state.docs = [{ id: ws, organizationId: org, name: "older-name" }];
    noteAttention(scoped("legacy-row"), update);
    expect(state.invokes[0]).toMatchObject({ args: { workspaceName: "visible" } });
  });
  it.each([
    [{ id: "named", branch: "private-prompt-branch", title: "Review workspace" }, "Review workspace"],
    [{ id: "untitled", branch: "private-prompt-branch", title: null }, "Untitled"],
    [{ id: "legacy", branch: "zeros/legacy-worktree" }, "legacy-worktree"],
    [{ id: "local:fixture", branch: "main", title: "Ignored title" }, "main"],
    [null, "Local folder"],
  ] as const)("uses the Local sidebar label %j → %s", (workspace, label) => {
    const id = `workspace-label-${workspace?.id ?? "folder"}`;
    const cwd = "/fixture/Local folder";
    const store = useSessionsStore.getState();
    if (workspace) state.workspaces = [{ path: cwd, ...workspace }];
    else state.projects = [{ id: "folder", repoRoot: cwd, repoSlug: "folder", name: "Display name",
      addedAt: 1, originUrl: null, isGitRepository: false }];
    store.patchSession(id, { cwd, status: "streaming" });
    const stop = startNotifyUser();
    try {
      store.patchSession(id, { pendingPermission: { permissionId: "local-p", request: {} } as never });
      expect(state.invokes.find(call => call.cmd === "notify_user_agent")?.args).toMatchObject({ workspaceName: label });
    } finally {
      stop();
    }
  });

  it.each(["teammate", "my-user"])("waits for the Cloud turn owner during attach before notifying for %s", async actor => {
    const id = scoped(`attach-${actor}`);
    const store = useSessionsStore.getState();
    const executionId = `execution-${actor}`;
    state.docs = [{ id: ws, organizationId: org, name: "branch-slug", title: "Cloud workspace" }];
    store.patchSession(id, { cwd: `cloud://${org}/${ws}`, sessionId: executionId, status: "streaming",
      foregroundTurnId: `attached-${actor}`, activeTurnStartedAt: 1 });
    const stop = startNotifyUser();
    try {
      store.patchSession(id, { pendingPermission: { permissionId: "replayed-p", request: {} } as never });
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent")).toHaveLength(0);
      store.applyBridgeUpdate({ sessionId: executionId, update: { sessionUpdate: "turn_state", state: "running",
        turnId: `attached-${actor}`, actingUserId: actor, startedAt: 1 } });
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent")).toEqual(actor === "my-user" ? [
        { cmd: "notify_user_agent", args: expect.objectContaining({ workspaceName: "Cloud workspace" }) },
      ] : []);
    } finally {
      stop();
    }
  });
  it("keeps a later request eligible after main suppressed a focused approval", async () => {
    const id = "focused-approval";
    const store = useSessionsStore.getState();
    store.patchSession(id, { cwd: "/repo", status: "streaming" });
    const stop = startNotifyUser();
    try {
      state.agentShown = false;
      store.patchSession(id, { pendingPermission: { permissionId: "p", request: {} } as never });
      await Promise.resolve();
      await Promise.resolve();
      state.agentShown = true;
      store.patchSession(id, { pendingPermission: null, pendingQuestions: [
        { questionId: "q", request: { blocking: true } } as never,
      ] });
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { chatId: id, workspaceName: "", kind: "approval" },
        { chatId: id, workspaceName: "", kind: "answer" },
      ]);
    } finally {
      stop();
    }
  });

  it("keeps a later request eligible while main is still suppressing an approval", async () => {
    const id = "pending-focused-approval";
    const store = useSessionsStore.getState();
    store.patchSession(id, { cwd: "/repo", status: "streaming" });
    const stop = startNotifyUser();
    try {
      let resolveApproval!: (shown: boolean) => void;
      state.agentShown = new Promise<boolean>(resolve => { resolveApproval = resolve; });
      store.patchSession(id, { pendingPermission: { permissionId: "p", request: {} } as never });
      state.agentShown = true;
      store.patchSession(id, { pendingPermission: null, pendingQuestions: [
        { questionId: "q", request: { blocking: true } } as never,
      ] });
      resolveApproval(false);
      await vi.waitFor(() => {
        expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
          { chatId: id, workspaceName: "", kind: "approval" },
          { chatId: id, workspaceName: "", kind: "answer" },
        ]);
      });
    } finally {
      stop();
    }
  });

  it("marks an attention chat unread unless on screen and hands main only routing and workspace metadata", () => {
    expect(noteAttention(scoped("chat-1"), { sessionUpdate: "turn_state" })).toBe(false);
    expect(noteAttention(scoped("chat-1"), update)).toBe(true);
    expect(chatUnread(scoped("chat-1"))).toBe(true);
    expect(state.invokes).toEqual([{ cmd: "notify_user_attention", args: { notificationId: update.notificationId, organizationId: org, workspaceId: ws, chatId: "chat-1", workspaceName: "", kind: "review" } }]);
    setChatsInView([scoped("chat-2")]);
    noteAttention(scoped("chat-2"), { ...update, notificationId: "1f0e0d0c-0b0a-4908-8706-050403020100" });
    expect(chatUnread(scoped("chat-2"))).toBe(false);
  });

  it("opens the exact cloud chat by organization and workspace ID regardless of its number", async () => {
    const open = vi.fn();
    state.docs = [{ id: ws, organizationId: org, number: 7 }];
    await openNotifiedChat({ workspaceId: ws, chatId: "chat-1" }, open);
    const otherOrg = "33333333-3333-4333-8333-333333333333";
    state.docs = [{ id: ws, organizationId: otherOrg }];
    await openNotifiedChat({ workspaceId: ws, chatId: "chat-2" }, open);
    expect(open.mock.calls).toEqual([
      [{ scheme: "zeros", kind: "cloud-workspace", organizationId: org, workspaceId: ws, chatId: "chat-1" }],
      [{ scheme: "zeros", kind: "cloud-workspace", organizationId: otherOrg, workspaceId: ws, chatId: "chat-2" }],
    ]);
    state.docs = [];
    await openNotifiedChat({ workspaceId: ws, chatId: "chat-1" }, open);
    expect(state.refreshed).toBe(1);
    expect(state.toasts).toEqual(["You don't have access to that chat."]);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("tells main which Local workspace is on screen, next to its chats", () => {
    const stop = startNotifyUser();
    try {
      const views = () => state.invokes.filter(call => call.cmd === "notify_user_view").map(call => (call.args as { chats: string[] }).chats);
      setWorkspaceInView("ws_a");
      setChatsInView(["chat-1"]);
      setWorkspaceInView("ws_a");
      setWorkspaceInView(null);
      expect(views()).toEqual([[], ["workspace:ws_a"], ["workspace:ws_a", "local:chat-1"], ["local:chat-1"]]);
    } finally { stop(); setWorkspaceInView(null); setChatsInView([]); }
  });

  it("shows a toast that main hands out once, whichever window or page takes it", async () => {
    state.waiting = ["Auto-fix paused on #42"];
    const stops = [startNotifyUser(), startNotifyUser()];
    try {
      await vi.waitFor(() => expect(state.said).toEqual(["Auto-fix paused on #42"]));
      const tell = state.listeners.get("notify-user:toast")!;
      state.waiting = ["Auto-fix paused on #7"];
      tell(null);
      tell(null);
      await vi.waitFor(() => expect(state.said).toEqual(["Auto-fix paused on #42", "Auto-fix paused on #7"]));
      stops.push(startNotifyUser());
      setWorkspaceInView("ws_a");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state.said).toHaveLength(2);
      expect(state.toasts).toEqual([]);
    } finally { for (const stop of stops) stop(); setWorkspaceInView(null); }
  });

  it("opens the workspace of a clicked notice about failed checks", async () => {
    const open = vi.fn();
    await openNotifiedChat({ localWorkspaceId: "ws_a" }, open);
    expect(open.mock.calls).toEqual([[{ scheme: "zeros", kind: "workspace", id: "ws_a", source: "notification" }]]);
  });

  it("passes helper origin only for marked Local completions and treats missing hints as personal", () => {
    const store = useSessionsStore.getState(), stop = startNotifyUser();
    const id = "origin", sessionId = "origin-execution";
    try {
      store.patchSession(id, { cwd: "/repo", sessionId, status: "streaming", agentId: "claude" });
      const turn = (turnId: string, state: "running" | "completed", agentStarted?: boolean) =>
        store.applyBridgeUpdate({ sessionId, update: { sessionUpdate: "turn_state", turnId, startedAt: 1, state, agentStarted } });
      turn("one", "completed", true);
      turn("two", "running");
      turn("two", "completed");
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { chatId: id, workspaceName: "", kind: "finished", turnId: "one", agentStarted: true },
        { chatId: id, workspaceName: "", kind: "finished", turnId: "two" },
      ]);
    } finally { stop(); }
  });

  it("keeps a helper's failure classification and groups only results without a follower", () => {
    const store = useSessionsStore.getState(), stop = startNotifyUser();
    const alerts = () => state.invokes.filter(call => call.cmd === "notify_user_agent");
    try {
      for (const reportsToAgent of [true, false]) {
        const id = reportsToAgent ? "reporting" : "independent";
        store.patchSession(id, { cwd: "/repo", sessionId: id, status: "streaming", agentId: "claude" });
        store.applyBridgeUpdate({ sessionId: id, update: {
          sessionUpdate: "turn_state", turnId: id, startedAt: 1, state: "completed",
          stopReason: "blocking_limit", agentStarted: true, reportsToAgent,
        } });
      }
      expect(alerts()).toMatchObject([{ args: { chatId: "independent", kind: "failed", agentStarted: true } }]);
    } finally { stop(); }
  });

  it("keeps a reporting helper quiet at completion without silencing the next turn", () => {
    const store = useSessionsStore.getState(), stop = startNotifyUser();
    const id = "helper-finish", sessionId = "helper-execution";
    try {
      store.patchSession(id, { cwd: "/repo", sessionId, status: "streaming", agentId: "claude" });
      const turn = (turnId: string, state: "running" | "completed", reportsToAgent = false) =>
        store.applyBridgeUpdate({ sessionId, update: { sessionUpdate: "turn_state", turnId, startedAt: 1, state, reportsToAgent } });
      turn("one", "completed", true);
      const alerts = () => state.invokes.filter(call => call.cmd === "notify_user_agent");
      expect(alerts()).toHaveLength(0);
      turn("two", "running");
      turn("two", "completed");
      expect(alerts()).toHaveLength(1);
    } finally { stop(); }
  });

  it("times each followed question from opening, cancelling on answer, stop and teardown", () => {
    vi.useFakeTimers();
    const store = useSessionsStore.getState(), stop = startNotifyUser();
    const id = "helper-question";
    const ask = (questionId: string) => store.patchSession(id, { pendingQuestions: [{
      questionId, request: { blocking: true, localAlertAt: Date.now() + 60_000 },
    } as never] });
    const alerts = () => state.invokes.filter(call => call.cmd === "notify_user_agent");
    try {
      store.patchSession(id, { cwd: "/repo", status: "streaming" });
      ask("answered");
      vi.advanceTimersByTime(59_999);
      expect(alerts()).toHaveLength(0);
      store.patchSession(id, { pendingQuestions: [] });
      ask("still-open");
      vi.advanceTimersByTime(59_999);
      expect(alerts()).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(alerts()).toMatchObject([{ args: { chatId: id, kind: "answer" } }]);
      store.patchSession(id, { pendingQuestions: [], status: "ready" });
      store.patchSession(id, { status: "streaming" });
      ask("stopped");
      store.patchSession(id, { lastStopReason: "cancelled", status: "ready" });
      vi.advanceTimersByTime(60_000);
      expect(alerts()).toHaveLength(1);
      store.patchSession(id, { status: "streaming", lastStopReason: null });
      ask("window-closed");
      stop();
      vi.advanceTimersByTime(60_000);
      expect(alerts()).toHaveLength(1);
    } finally { stop(); vi.useRealTimers(); }
  });

  it("resumes a followed question at its original deadline and never alerts for an older turn", () => {
    vi.useFakeTimers();
    const store = useSessionsStore.getState(), stop = startNotifyUser();
    const ask = (id: string) => {
      store.patchSession(id, { cwd: "/repo", status: "streaming", foregroundTurnId: id });
      store.patchSession(id, { pendingQuestions: [{ questionId: id, request: {
        blocking: true, localAlertAt: Date.now() + 1_000,
      } } as never] });
    };
    try {
      ask("replayed");
      ask("replaced");
      store.patchSession("replaced", { foregroundTurnId: "next" });
      vi.advanceTimersByTime(1_000);
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent")).toMatchObject([
        { args: { chatId: "replayed", kind: "answer", turnId: "replayed", agentStarted: true, followedQuestion: true } },
      ]);
    } finally { stop(); vi.useRealTimers(); }
  });

  it("sends one alert per turn even after duplicate requests, later questions and completion", async () => {
    const store = useSessionsStore.getState();
    const local = "local-notification-chat";
    store.patchSession(local, { cwd: "/repo", status: "streaming", agentId: "claude", foregroundTurnId: "approval-turn" });
    const stop = startNotifyUser();
    const permission = { permissionId: "p", request: { toolCall: {}, options: [] }, agentId: "claude" } as never;
    const question = { questionId: "q", request: { blocking: true, questions: [] }, agentId: "claude" };
    try {
      store.patchSession(local, { pendingPermission: permission });
      store.patchSession(local, { pendingQuestions: [question as never] });
      store.patchSession(local, { pendingQuestions: [{ ...question, questionId: "q2" } as never] });
      store.patchSession(local, { pendingPermission: null, pendingQuestions: [] });
      store.patchSession(local, { pendingPermission: permission });
      store.patchSession(local, { pendingPermission: null });
      store.patchSession(local, { pendingQuestions: [{ ...question, request: { ...question.request, blocking: false } } as never] });
      store.patchSession(local, { status: "ready", lastStopReason: "end_turn" });
      await Promise.resolve();
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { chatId: local, workspaceName: "", kind: "approval", turnId: "approval-turn" },
      ]);
    } finally {
      stop();
    }
  });

  it.each(["teammate", "cancelled", "notify-user"] as const)(
    "does not send completion past %s",
    reason => {
      const id = scoped(reason);
      const store = useSessionsStore.getState();
      const stop = startNotifyUser();
      try {
        store.patchSession(id, { cwd: `cloud://${org}/${ws}`, status: "streaming", agentId: "claude",
          actingUserId: reason === "teammate" ? "another-user" : "my-user" });
        if (reason === "notify-user") noteAttention(id, update);
        if (reason === "teammate") store.patchSession(id, { pendingPermission: {
          permissionId: "teammate-p", request: {}, agentId: "claude",
        } as never });
        store.patchSession(id, { status: "ready", pendingPermission: null, actingUserId: null,
          lastStopReason: reason === "cancelled" ? "cancelled" : "end_turn" });
        expect(state.invokes.filter(call => call.cmd === "notify_user_agent")).toEqual([]);
      } finally {
        stop();
      }
    },
  );

  it("allows a new turn to ask once after an earlier turn already alerted", () => {
    const id = "two-notified-turns";
    const store = useSessionsStore.getState();
    const stop = startNotifyUser();
    try {
      for (const turn of ["first", "second"]) {
        store.patchSession(id, { cwd: "/some-worktree", status: "streaming", foregroundTurnId: turn });
        store.patchSession(id, { pendingQuestions: [{
          questionId: "first-question", request: { blocking: true, nativeRequestId: "same-request" },
        } as never] });
        store.patchSession(id, { pendingQuestions: [{
          questionId: "next-question", request: { blocking: true },
        } as never] });
        store.patchSession(id, { status: "ready", pendingQuestions: [] });
      }
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { chatId: id, workspaceName: "", kind: "answer", turnId: "first" },
        { chatId: id, workspaceName: "", kind: "answer", turnId: "second" },
      ]);
    } finally {
      stop();
    }
  });

  it("tells main which cloud chats are on screen, marks device arrivals unread, and takes a click made while the window was closed", async () => {
    state.docs = [{ id: ws, organizationId: org, number: 7 }];
    state.pendingOpen = { workspaceId: ws, chatId: "chat-9" };
    setChatsInView([scoped("chat-1"), "/local/chat"]);
    const stop = startNotifyUser();
    expect(state.invokes[0]).toEqual({ cmd: "notify_user_view", args: { chats: [`${ws}/chat-1`, "local:/local/chat"] } });
    await vi.waitFor(() => expect(state.open).toHaveBeenCalledWith({
      scheme: "zeros", kind: "cloud-workspace", organizationId: org, workspaceId: ws, chatId: "chat-9",
    }));
    state.listeners.get("notify-user:attention")!({ workspaceId: ws, chatId: "chat-3" });
    await vi.waitFor(() => expect(chatUnread(scoped("chat-3"))).toBe(true));
    setChatsInView([]);
    expect(state.invokes.at(-1)).toEqual({ cmd: "notify_user_view", args: { chats: [] } });
    stop();
    expect(state.listeners.size).toBe(0);
  });

  it("notifies once when a Local turn fails with follow-ups still paused", () => {
    const store = useSessionsStore.getState(), id = "local-failure", sessionId = "execution";
    store.patchSession(id, { cwd: "/repo", sessionId, status: "streaming", agentId: "codex", foregroundTurnId: "turn",
      messages: [{ id: "next", kind: "text", role: "user", text: "Next", createdAt: 1, queued: true }] });
    store.setPendingLocalTurn(id, "turn");
    const stop = startNotifyUser();
    try {
      store.applyBridgeUpdate({ sessionId, update: { sessionUpdate: "turn_state", turnId: "turn", startedAt: 1, state: "failed" } },
        chatId => store.patchSession(chatId, { queuePaused: true, queuePauseReason: "turn-failed" }));
      store.setPendingLocalTurn(id, null);
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { chatId: id, kind: "failed", workspaceName: "", turnId: "turn" },
      ]);
    } finally {
      stop();
    }
  });

  it.each(["blocking_limit", "prompt_too_long"] as const)("alerts on a completed Claude turn stopped by %s", stopReason => {
    const store = useSessionsStore.getState();
    const id = "limit-" + stopReason;
    store.patchSession(id, { sessionId: id, status: "streaming", agentId: "claude" });
    const stop = startNotifyUser();
    try {
      store.applyBridgeUpdate({ sessionId: id, update: { sessionUpdate: "turn_state", turnId: "t",
        state: "running", startedAt: 1 } });
      store.applyBridgeUpdate({ sessionId: id, update: { sessionUpdate: "background_tasks_update",
        tasks: [], waiting: false, activity: { state: "idle", startedAt: 1 } } });
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent")).toHaveLength(0);
      store.applyBridgeUpdate({ sessionId: id, update: { sessionUpdate: "turn_state", turnId: "t",
        state: "completed", startedAt: 1, stopReason } });
      expect(state.invokes.find(call => call.cmd === "notify_user_agent")?.args).toMatchObject({ kind: "failed" });
    } finally {
      stop();
    }
  });

  it.each(["auth-required", "ready"] as const)("alerts on a %s turn with a saved error", (status) => {
    const store = useSessionsStore.getState();
    store.patchSession("local", { status: "streaming", agentId: "claude" });
    const stop = startNotifyUser();
    try {
      store.patchSession("local", { status, error: "Disconnected" });
      expect(state.invokes.find(call => call.cmd === "notify_user_agent")?.args).toMatchObject({ kind: "failed" });
    } finally {
      stop();
    }
  });

  it.each([["ready", "finished"], ["failed", "failed"]] as const)("notifies an attached Cloud chat's %s transition with its complete address", (status, kind) => {
    const id = scoped(`chat-${status}`);
    const store = useSessionsStore.getState();
    const sessionId = `execution-${status}`;
    store.patchSession(id, { cwd: `cloud://${org}/${ws}`, sessionId, status: "streaming", agentId: "claude" });
    const stop = startNotifyUser();
    try {
      store.applyBridgeUpdate({
        sessionId,
        update: { sessionUpdate: "turn_state", turnId: `turn-${status}`, startedAt: 1,
          state: status === "ready" ? "completed" : "failed" },
      });
      const target = { organizationId: org, workspaceId: ws, chatId: `chat-${status}`, workspaceName: "" };
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { ...target, kind, turnId: `turn-${status}` },
      ]);
    } finally {
      stop();
    }
  });
});

it("withdraws the Mac view while hidden and republishes the current deck and side chat when visible", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
  setChatsInView(["a"]);
  const stop = startNotifyUser("account-a");
  try {
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    setChatsInView([scoped("b")]);
    const collapse = registerChatInView("c");
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    collapse();
    stop();
    page.dispatchEvent(new Event("visibilitychange"));
    expect(state.invokes.filter(call => call.cmd === "notify_user_view").map(call => call.args)).toEqual(
      [["local:a"], [], [ws + "/b", "local:c"], [ws + "/b"], []].map(chats => ({ chats, accountId: "account-a", ready: [] })),
    );
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it("reports selection immediately but only counts mounted readable transcripts towards dismissal", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  const chat = scoped("waiting");
  setChatsInView([chat, "local"]);
  const stop = startNotifyUser("account-a");
  const views = () => state.invokes.filter(call => call.cmd === "notify_user_view").map(call => call.args);
  const base = { accountId: "account-a", chats: [ws + "/waiting", "local:local"] };
  try {
    expect(views()).toEqual([{ ...base, ready: [] }]);
    const leave = registerReadableChat(chat);
    expect(views().at(-1)).toEqual({ ...base, ready: [ws + "/waiting"] });
    leave();
    expect(views().at(-1)).toEqual({ ...base, ready: [] });
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it("on a Mac, a workspace in front of the person is in view but isn't a chat that was read", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
  setChatsInView(["local"]);
  setWorkspaceInView("ws_a");
  const stop = startNotifyUser("account-a");
  const views = () => state.invokes.filter(call => call.cmd === "notify_user_view").map(call => call.args);
  try {
    const leave = registerReadableChat("local");
    expect(views().at(-1)).toEqual({ accountId: "account-a", chats: ["workspace:ws_a", "local:local"], ready: ["local:local"] });
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(views().at(-1)).toEqual({ accountId: "account-a", chats: [], ready: [] });
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(views().at(-1)).toMatchObject({ chats: ["workspace:ws_a", "local:local"] });
    leave();
    stop();
    expect(views().at(-1)).toEqual({ accountId: "account-a", chats: [], ready: [] });
  } finally {
    stop();
    setWorkspaceInView(null);
    vi.unstubAllGlobals();
  }
});
