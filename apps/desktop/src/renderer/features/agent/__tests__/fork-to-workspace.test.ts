// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import type { Workspace } from "../../../platform/git";
import type { ChatThread } from "../../../state/store";
import type { AgentMessage } from "../use-agent-session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const loadFullTranscript = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
/** What each toast that stays says, by its id. */
const signs = vi.hoisted(() => new Map<string, string>());
const attach = vi.hoisted(() => vi.fn());
const organization = vi.hoisted(() => ({ active: null as null | { id: string; isPersonal: boolean } }));
vi.mock("../agent-history-client", async (original) => ({
  ...(await original<typeof import("../agent-history-client")>()),
  loadFullTranscript,
  dbDeleteUnusedChat: async () => {},
}));
vi.mock("../composer-text-attachment-delivery", () => ({ deliverTextAttachmentToChat: attach, trackPendingTextAttachmentDelivery: () => {} }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...(await original<typeof import("../../../shared/ui/primitives/elements")>()),
  toast: {
    error: toastError, success: vi.fn(),
    info: (text: string, { id }: { id: string }) => { signs.set(id, text); },
    isShown: (id: string) => signs.has(id),
    dismiss: (id: string) => { signs.delete(id); },
  },
}));
vi.mock("../../team/team-store", async (original) => ({
  ...(await original<typeof import("../../team/team-store")>()),
  getActiveOrganizationSnapshot: () => organization.active,
  getActiveOrganizationIdSnapshot: () => organization.active?.id ?? null,
}));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) => feature !== "unified-workspaces",
}));

const { setActiveBridge } = await import("../../../platform/bridge/active-bridge");
const { useWorkspaceStore } = await import("../../../state/workspace-store");
const { BLANK, useSessionsStore } = await import("../sessions-store");
const { setWorkspaceRowsForTesting } = await import("../../../state/use-projects");
const { upsertProject } = await import("../../../state/projects-store");
const { usePendingWorkspacesStore } = await import("../../../state/pending-workspaces");
const { forkToNewWorkspace, movePaths, useForkQuestion, useForkToWorkspace } = await import("../fork-to-workspace");
const { ForkToWorkspaceDialogHost } = await import("../fork-to-workspace-dialog");
const { TooltipProvider } = await import("../../../shared/ui/primitives/tooltip");

const FROM = "/zeros/workspaces/app/w-1";
const chat: ChatThread = {
  id: "source", folder: FROM, kind: "chat", agentId: "codex", agentName: "Codex", model: "gpt-6.1-sol", effort: "high",
  permissionMode: "auto", title: "Fix the login", createdAt: 1, updatedAt: 1,
  additionalDirectories: [`${FROM}/docs`, "/shared/notes"],
};
const row = (over: Partial<Workspace> = {}): Workspace => ({
  id: "ws_source", repoSlug: "app", repoRoot: "/repo/app", branch: "zeros/boston", baseBranch: "main", path: FROM,
  status: "in-progress", createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null,
  agentId: null, lastActiveAt: null, ...over,
}) as Workspace;
const history = [
  { kind: "text", role: "user", id: "p1", text: `Look at ${FROM}/src/login.ts`, createdAt: 1 },
  { kind: "text", role: "agent", id: "a1", text: `Fixed ${FROM}/src/login.ts, compared with ${FROM}2/src/login.ts.`, createdAt: 2 },
] as AgentMessage[];

/** An engine that answers what a fork asks, and lists what was created. */
let rows: Workspace[];
let calls: { op: string; params: Record<string, unknown> }[];
let check: () => unknown;
let agentsWorking: boolean;
let createReply: (params: Record<string, unknown>) => Promise<Workspace>;
const ops = () => calls.map((call) => call.op).filter((op) => op.startsWith("workspace.") && op !== "workspace.list");
const sent = (op: string) => calls.filter((call) => call.op === op).map((call) => call.params);
/** The checks that read the folder. */
const checks = () => sent("workspace.forkCheck").filter((params) => !params.agentsOnly);

function engine(): RuntimeClient {
  let next = 1;
  const answer = async (op: string, params: Record<string, unknown>) => {
    if (op === "workspace.forkCheck") return params.agentsOnly ? { repositories: [], agentsWorking } : check();
    if (op === "workspace.prepareCreate") {
      const n = ++next;
      return { workspaceId: `ws_${n}`, path: `/zeros/workspaces/app/w-${n}`, repoSlug: "app", branch: `zeros/city-${n}`, number: n };
    }
    if (op === "workspace.create") return createReply(params);
    if (op === "workspace.list") return { workspaces: rows };
    return {};
  };
  return {
    status: "connected", on: () => () => {}, onStatusChange: () => () => {}, onMessage: () => () => {},
    request: async ({ op, params }: { op: string; params: Record<string, unknown> }) => {
      calls.push({ op, params });
      try {
        return { type: "WORKSPACE_RESPONSE", result: await answer(op, params) };
      } catch (error) {
        return { type: "WORKSPACE_ERROR", ...(error as object) };
      }
    },
  } as unknown as RuntimeClient;
}
const refusal = (message: string, remediation?: string) =>
  ({ code: "VALIDATION_FAILED", message, ...(remediation ? { remediation } : {}) });

let project: ReturnType<typeof upsertProject>;
beforeEach(() => {
  vi.clearAllMocks();
  signs.clear();
  localStorage.clear();
  rows = [row()];
  calls = [];
  check = () => ({ repositories: [], agentsWorking });
  agentsWorking = false;
  createReply = async (params) => {
    const created = row({ id: String(params.preparedId), branch: String(params.preparedBranch), path: `/zeros/workspaces/app/w-${String(params.preparedId).slice(3)}` });
    rows = [...rows, created];
    return created;
  };
  loadFullTranscript.mockResolvedValue({ complete: true, messages: history });
  organization.active = null;
  setActiveBridge(engine());
  project = upsertProject({ repoRoot: "/repo/app", repoSlug: "app", isGitRepository: true });
  setWorkspaceRowsForTesting("app", rows);
  useWorkspaceStore.setState({ chats: [chat], activeChatId: chat.id, activePage: "workspace" });
  useSessionsStore.setState({ sessions: { source: { ...BLANK, agentId: "codex", status: "ready", messages: history } }, pendingLocalTurns: {} });
  usePendingWorkspacesStore.setState({ creates: [], settlingFolders: {} });
  useForkQuestion.setState({ question: null });
});
afterEach(() => { document.body.innerHTML = ""; });

const forked = () => useWorkspaceStore.getState().chats.filter((candidate) => candidate.sourceChatId === chat.id);

describe("forking a chat into its own workspace", () => {
  it("opens the same agent, model and mode there, with a history that points at the new folder", async () => {
    await forkToNewWorkspace(chat, row(), project);
    const [fresh] = forked();
    expect(fresh).toMatchObject({
      folder: "/zeros/workspaces/app/w-2", agentId: "codex", model: "gpt-6.1-sol", effort: "high", permissionMode: "auto",
      title: "Untitled", additionalDirectories: ["/shared/notes"],
    });
    expect(useWorkspaceStore.getState().activeChatId).toBe(fresh.id);
    const [create] = sent("workspace.create");
    expect(create).toMatchObject({
      repoRoot: "/repo/app", organizationId: null, placement: "local", preparedId: "ws_2", optimisticChatId: fresh.id,
      fork: { workspaceId: "ws_source", leaveBehind: [] },
    });
    // The engine reads the commit and the base branch itself.
    expect(create).not.toHaveProperty("baseBranch");
    expect(attach).toHaveBeenCalledTimes(1);
    const [target, attachment] = attach.mock.calls[0];
    expect(target).toBe(fresh.id);
    expect(attachment.text).toContain("/zeros/workspaces/app/w-2 · concise transcript");
    expect(attachment.text).toContain("Look at /zeros/workspaces/app/w-2/src/login.ts");
    expect(attachment.text).toContain(`compared with ${FROM}2/src/login.ts`);
    expect(attachment.text).not.toContain(`${FROM}/`);
    // Nothing is sent until the person writes.
    expect(useWorkspaceStore.getState().pendingAutoSend).toEqual({});
    expect(useForkQuestion.getState().question).toBeNull();
  });

  it("asks first about an agent at work and repositories inside, and stops when the answer is no", async () => {
    check = () => ({ repositories: ["vendor/lib"], agentsWorking });
    agentsWorking = true;
    const stopped = forkToNewWorkspace(chat, row(), project);
    await vi.waitFor(() => expect(useForkQuestion.getState().question).toMatchObject({ repositories: ["vendor/lib"], agentsWorking: true }));
    useForkQuestion.getState().question!.answer(false);
    await stopped;
    expect(ops()).not.toContain("workspace.prepareCreate");
    expect(forked()).toEqual([]);

    const going = forkToNewWorkspace(chat, row(), project);
    await vi.waitFor(() => expect(useForkQuestion.getState().question).not.toBeNull());
    useForkQuestion.getState().question!.answer(true);
    await going;
    expect(sent("workspace.create")).toEqual([expect.objectContaining({ fork: { workspaceId: "ws_source", leaveBehind: ["vendor/lib"] } })]);
  });

  it("creates nothing when the workspace can't be forked or the history can't be read", async () => {
    check = () => { throw refusal("This workspace has unresolved conflicts.", "Resolve the conflicts, then fork again."); };
    await forkToNewWorkspace(chat, row(), project);
    expect(toastError).toHaveBeenLastCalledWith("Couldn't fork to new workspace: This workspace has unresolved conflicts.", {
      description: "Resolve the conflicts, then fork again.",
    });
    check = () => ({ repositories: [], agentsWorking });
    loadFullTranscript.mockRejectedValue(new Error("history unavailable"));
    await forkToNewWorkspace(chat, row(), project);
    expect(toastError).toHaveBeenLastCalledWith("Couldn't fork to new workspace: history unavailable");
    expect(new Set(ops())).toEqual(new Set(["workspace.forkCheck"]));
    expect(forked()).toEqual([]);
    expect(useWorkspaceStore.getState().activeChatId).toBe("source");
  });

  it("removes the new chat and returns to the original one when the copy fails", async () => {
    // A more recent chat elsewhere, which plain create would fall back to.
    useWorkspaceStore.setState({ chats: [chat, { ...chat, id: "elsewhere", folder: "/zeros/workspaces/app/w-9", updatedAt: 9e15 }] });
    createReply = async () => { throw refusal("This workspace's files couldn't be copied: No space left on device"); };
    await forkToNewWorkspace(chat, row(), project);
    expect(forked()).toEqual([]);
    expect(useWorkspaceStore.getState().activeChatId).toBe("source");
    expect(usePendingWorkspacesStore.getState()).toMatchObject({ creates: [], settlingFolders: {} });
    expect(toastError).toHaveBeenLastCalledWith(
      "Couldn't fork to new workspace: This workspace's files couldn't be copied: No space left on device", { description: undefined });
  });

  it("leaves a person who moved on where they are when the copy fails", async () => {
    let fail!: () => void;
    createReply = () => new Promise((_, reject) => { fail = () => reject(refusal("No")); });
    const running = forkToNewWorkspace(chat, row(), project);
    await vi.waitFor(() => expect(sent("workspace.create")).toHaveLength(1));
    const elsewhere = { ...chat, id: "elsewhere", folder: "/zeros/workspaces/app/w-9" };
    useWorkspaceStore.setState((state) => ({ chats: [...state.chats, elsewhere], activeChatId: "elsewhere" }));
    fail();
    await running;
    expect(useWorkspaceStore.getState().activeChatId).toBe("elsewhere");
  });

  it("says so while a slow check runs, until the new workspace or a question is on screen", async () => {
    let answer!: (found: unknown) => void;
    const slow = () => new Promise((resolve) => { answer = resolve; });
    check = slow;
    const going = forkToNewWorkspace(chat, row(), project);
    await vi.waitFor(() => expect([...signs.values()]).toEqual(["Forking to new workspace…"]));
    answer({ repositories: [], agentsWorking });
    await going;
    expect(signs.size).toBe(0);

    agentsWorking = true;
    const asking = forkToNewWorkspace(chat, row(), project);
    await vi.waitFor(() => expect(signs.size).toBe(1));
    answer({ repositories: [], agentsWorking });
    await vi.waitFor(() => expect(useForkQuestion.getState().question).not.toBeNull());
    expect(signs.size).toBe(0);
    useForkQuestion.getState().question!.answer(false);
    await asking;
    expect(signs.size).toBe(0);
  });

  it("forks once for a double click, and again once the first is on screen", async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const create = createReply;
    createReply = async (params) => { await held; return create(params); };
    const first = forkToNewWorkspace(chat, row(), project);
    await forkToNewWorkspace(chat, row(), project);
    expect([...signs.values()]).toEqual(["Still forking this chat…"]);
    await vi.waitFor(() => expect(sent("workspace.create")).toHaveLength(1));
    expect(signs.size).toBe(0);
    // The first is still being copied.
    const second = forkToNewWorkspace(chat, row(), project);
    await vi.waitFor(() => expect(sent("workspace.create")).toHaveLength(2));
    finish();
    await Promise.all([first, second]);
    expect(forked().map((fresh) => fresh.folder)).toEqual(["/zeros/workspaces/app/w-2", "/zeros/workspaces/app/w-3"]);
    expect(new Set(sent("workspace.create").map((params) => params.preparedBranch)).size).toBe(2);
  });
});

it("moves only paths into the folder itself", () => {
  const move = (text: string) => movePaths(text, "/w/w-1", "/w/w-2");
  expect(move("/w/w-1/a.ts, `/w/w-1`, /w/w-1. and /w/w-1:3")).toBe("/w/w-2/a.ts, `/w/w-2`, /w/w-2. and /w/w-2:3");
  expect(move("/w/w-12/a.ts /w/w-1-old /w/w-1.bak /w/w-1é")).toBe("/w/w-12/a.ts /w/w-1-old /w/w-1.bak /w/w-1é");
});

describe("where the item shows", () => {
  function item(source: ChatThread | undefined) {
    const host = document.createElement("div");
    const root = createRoot(host);
    let result: ReturnType<typeof useForkToWorkspace> = null;
    const Probe = () => { result = useForkToWorkspace(source); return null; };
    act(() => root.render(createElement(Probe)));
    act(() => root.unmount());
    return result as ReturnType<typeof useForkToWorkspace>;
  }
  it("reads ahead of the click, once, and quietly", async () => {
    const offered = item(chat)!;
    offered.warm();
    offered.warm();
    await vi.waitFor(() => expect(checks()).toHaveLength(1));
    offered.fork();
    await vi.waitFor(() => expect(sent("workspace.create")).toHaveLength(1));
    expect(checks()).toHaveLength(1);
    expect(loadFullTranscript).toHaveBeenCalledTimes(1);

    // Only the click says what went wrong, and the next one asks again.
    check = () => { throw refusal("This workspace has unresolved conflicts."); };
    offered.warm();
    await vi.waitFor(() => expect(checks()).toHaveLength(2));
    expect(toastError).not.toHaveBeenCalled();
    offered.fork();
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    offered.fork();
    await vi.waitFor(() => expect(checks()).toHaveLength(3));

    useSessionsStore.getState().patchSession("source", { status: "streaming" });
    item(chat)!.warm();
    expect(checks()).toHaveLength(3);
  });

  it("reads again when a turn finished since the hover, so the history has it as the files do", async () => {
    const offered = item(chat)!;
    offered.warm();
    await vi.waitFor(() => expect(checks()).toHaveLength(1));
    // An ordinary send leaves the chat's own row as it was.
    const later = [...history,
      { kind: "text", role: "user", id: "p2", text: "Now the logout", createdAt: 3 },
      { kind: "text", role: "agent", id: "a2", text: "Fixed the logout too.", createdAt: 4 },
    ] as AgentMessage[];
    loadFullTranscript.mockResolvedValue({ complete: true, messages: later });
    useSessionsStore.getState().patchSession("source", { status: "streaming", messages: later.slice(0, 3) });
    useSessionsStore.getState().patchSession("source", { status: "ready", messages: later });
    offered.fork();
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
    expect(attach.mock.calls[0][1].text).toContain("Fixed the logout too.");
    expect(checks()).toHaveLength(2);
  });

  it("asks about an agent that started working since the hover", async () => {
    const offered = item(chat)!;
    offered.warm();
    await vi.waitFor(() => expect(checks()).toHaveLength(1));
    agentsWorking = true;
    offered.fork();
    await vi.waitFor(() => expect(useForkQuestion.getState().question).toMatchObject({ repositories: [], agentsWorking: true }));
    expect(checks()).toHaveLength(1);
    expect(ops()).not.toContain("workspace.prepareCreate");
    useForkQuestion.getState().question!.answer(false);
  });

  const only = (over: Partial<Workspace>) => setWorkspaceRowsForTesting("app", [row(over)]);

  it("offers a Local worktree, and says why not while this chat's agent works", () => {
    expect(item(chat)).toMatchObject({ disabled: false, disabledReason: null });
    // A historical organization-owned Local row forks like any other; the new one is Personal.
    only({ organizationId: "org-1" });
    expect(item(chat)).toMatchObject({ disabled: false });
    useSessionsStore.getState().patchSession("source", { status: "streaming" });
    expect(item(chat)?.disabledReason).toBe("The agent is still working");
    // In its first turn too: `disabled` as well would hide the reason.
    useSessionsStore.getState().patchSession("source", { messages: history.slice(0, 1) });
    expect(item(chat)).toMatchObject({ disabled: false, disabledReason: "The agent is still working" });
    useSessionsStore.getState().patchSession("source", { status: "ready" });
    expect(item(chat)).toMatchObject({ disabled: true, disabledReason: null });
  });

  it("is absent where no Local worktree in Code could be copied", () => {
    expect(item(undefined)).toBeNull();
    expect(item({ ...chat, kind: "terminal" })).toBeNull();
    expect(item({ ...chat, archived: true })).toBeNull();
    // A plain folder, or a repository's own checkout, has no workspace row.
    expect(item({ ...chat, folder: "/repo/app" })).toBeNull();
    for (const over of [{ kind: "design" as const }, { placement: "cloud" as const }, { placement: "remote" as const }, { present: false }, { repoRoot: "/repo/closed" }]) {
      only(over);
      expect(item(chat), JSON.stringify(over)).toBeNull();
    }
    only({});
    // Create opens the Cloud page there instead of making a Local workspace.
    organization.active = { id: "org-1", isPersonal: false };
    expect(item(chat)).toBeNull();
  });
});

describe("the question", () => {
  function open(repositories: string[], agentsWorking: boolean) {
    const answer = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => {
      useForkQuestion.setState({ question: { repositories, agentsWorking, answer } });
      root.render(createElement(TooltipProvider, null, createElement(ForkToWorkspaceDialogHost)));
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    const press = (label: string) => act(() => Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent?.startsWith(label))!.click());
    return { answer, dialog, press, close: () => act(() => root.unmount()) };
  }

  it("names each repository that stays behind", () => {
    const view = open(["vendor/lib", "a", "b", "c", "d", "e", "f"], false);
    expect(view.dialog.textContent).toContain("vendor/lib");
    expect(view.dialog.textContent).toContain("and 2 more");
    expect(view.dialog.textContent).not.toContain("An agent is working");
    view.press("Cancel");
    expect(view.answer).toHaveBeenCalledWith(false);
    view.close();
  });

  it("says that an agent's half-done edits come along", () => {
    const view = open([], true);
    expect(view.dialog.textContent).toContain("half-done edits included");
    view.press("Fork");
    expect(view.answer).toHaveBeenCalledWith(true);
    view.close();
  });
});
