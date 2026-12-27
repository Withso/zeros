// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import type { ChatThread } from "../../../state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  live: [] as Workspace[],
  archived: [] as Workspace[],
  projects: [] as unknown[],
  localLink: true,
  cloudLink: true,
  cloudChat: true,
  reader: false,
  forkable: true,
  unread: false,
  toWorkspace: null as null | { fork: () => void; warm: () => void; disabled: boolean; disabledReason: string | null },
}));
const actions = vi.hoisted(() => ({ fork: vi.fn(), markUnread: vi.fn() }));
vi.mock("../../../features/agent/fork-to-workspace", () => ({ useForkToWorkspace: () => fixture.toWorkspace }));
vi.mock("../../../features/agent/fork-chat-tab", () => ({
  canForkChat: () => fixture.forkable,
  forkChatFromLatestTurn: actions.fork,
}));
vi.mock("../../../features/agent/chat-unread", () => ({
  markChatUnread: actions.markUnread,
  useChatUnread: () => fixture.unread,
}));
vi.mock("../../../state/cloud-workspace-creators", () => ({ useCloudFolderIsReader: () => fixture.reader }));
const copies = vi.hoisted(() => ({
  transcript: vi.fn(async () => {}),
  local: vi.fn(async () => {}),
  cloud: vi.fn(async () => {}),
}));
vi.mock("../../../state/use-projects", () => ({
  useLiveWorkspaces: () => ({ workspaces: fixture.live }),
  useArchivedWorkspaces: () => ({ workspaces: fixture.archived }),
  useProjects: () => ({ projects: fixture.projects }),
}));
vi.mock("../../copy-chat-transcript", () => ({ copyChatTranscript: copies.transcript }));
vi.mock("../../../state/local-link-actions", () => ({
  copyLocalLink: copies.local,
  useCanCopyLocalLink: (workspace: Workspace | null) => fixture.localLink && !!workspace,
}));
vi.mock("../../../state/cloud-workspace-link-actions", () => ({
  copyCloudChatLink: copies.cloud,
  useCanCopyCloudChatLink: (workspace: Workspace | null) => fixture.cloudLink && !!workspace,
  isCloudChatOfWorkspace: () => fixture.cloudChat,
}));

import { useWorkspaceStore } from "../../../state/store";
import { SHORTCUT_CATEGORIES } from "../../../../../shared/shortcut-table";
import { SessionContextMenu } from "../session-context-menu";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const workspace = (path: string): Workspace => ({ id: path, path, repoRoot: path, repoSlug: "r", branch: "b" } as Workspace);
const chat = (folder: string, extra: Partial<ChatThread> = {}): ChatThread =>
  ({ id: "chat-1", title: "Fix the login", folder, agentId: "claude", createdAt: 1, updatedAt: 1, ...extra }) as ChatThread;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(fixture, { live: [], archived: [], projects: [], localLink: true, cloudLink: true, cloudChat: true, reader: false, forkable: true, unread: false, toWorkspace: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

function openOn(session: ChatThread) {
  act(() => root.render(createElement(SessionContextMenu, { chat: session, children: createElement("button", { type: "button" }, "Session") })));
  const trigger = host.querySelector("button")!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
  return () => Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent);
}
const choose = (label: string) => {
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((node) => node.textContent === label)!;
  act(() => item.click());
};

describe("a session's right-click menu", () => {
  it("copies a Local session's concise or full transcript, or its link", () => {
    fixture.live = [workspace("/repo/w")];
    const items = openOn(chat("/repo/w"));
    expect(items()).toEqual(["Mark as unread", "Fork to new tab", "Copy concise transcript", "Copy full transcript", "Copy link"]);
    choose("Copy full transcript");
    expect(copies.transcript).toHaveBeenCalledWith("chat-1", "full", expect.objectContaining({ title: "Fix the login", folder: "/repo/w" }));

    openOn(chat("/repo/w"));
    choose("Copy link");
    expect(copies.local).toHaveBeenCalledWith(fixture.live[0], "chat-1");
    expect(copies.cloud).not.toHaveBeenCalled();
  });

  it("forks to a new workspace where that is offered, or says why not now", () => {
    fixture.live = [workspace("/repo/w")];
    const fork = vi.fn(), warm = vi.fn();
    fixture.toWorkspace = { fork, warm, disabled: false, disabledReason: null };
    const items = openOn(chat("/repo/w"));
    expect(items().slice(0, 3)).toEqual(["Mark as unread", "Fork to new tab", "Fork to new workspace"]);
    const offered = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === "Fork to new workspace")!;
    act(() => offered.focus());
    expect(warm).toHaveBeenCalled();
    choose("Fork to new workspace");
    expect(fork).toHaveBeenCalledOnce();

    fixture.toWorkspace = { fork, warm, disabled: false, disabledReason: "Agent is working" };
    openOn(chat("/repo/w"));
    const blocked = Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) => item.textContent === "Fork to new workspace")!;
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    choose("Fork to new workspace");
    expect(fork).toHaveBeenCalledOnce();
    // Archived history keeps the copy items only.
    openOn(chat("/repo/w", { archived: true }));
    expect(items()).not.toContain("Fork to new workspace");
  });

  // A registered plain folder has no managed workspace row; its session links
  // through the folder's own workspace, as the open view resolves it.
  it("copies a Local link for a session in a registered plain folder", () => {
    fixture.projects = [{ id: "plain", name: "Notes", repoRoot: "/plain", repoSlug: "plain", originUrl: null, addedAt: 1, isGitRepository: false }];
    openOn(chat("/plain/docs"));
    choose("Copy link");
    expect(copies.local).toHaveBeenCalledWith(expect.objectContaining({ repoRoot: "/plain" }), "chat-1");
  });

  it("copies a cloud session's web link", () => {
    fixture.live = [workspace(CLOUD)];
    openOn(chat(CLOUD));
    choose("Copy concise transcript");
    expect(copies.transcript).toHaveBeenCalledWith("chat-1", "concise", expect.anything());
    openOn(chat(CLOUD));
    choose("Copy link");
    expect(copies.cloud).toHaveBeenCalledWith(fixture.live[0], "chat-1");
  });

  it("shows the focused session the keys the shortcuts list gives Copy link and Fork", () => {
    const listed = (id: string) => SHORTCUT_CATEGORIES.flatMap((category) => category.shortcuts).find((entry) => entry.id === id)!.keys.join("");
    fixture.live = [workspace("/repo/w")];
    useWorkspaceStore.setState({ activeChatId: "chat-1" });
    try {
      const items = openOn(chat("/repo/w"))();
      expect(items).toContain(`Copy link${listed("copy-link")}`);
      expect(items).toContain(`Fork to new tab${listed("fork-chat")}`);
    } finally {
      useWorkspaceStore.setState({ activeChatId: null });
    }
  });

  // Archived workspaces and closed chats still copy their transcripts; a link
  // only goes to a session that can open.
  it("copies transcripts without a link where none can open", () => {
    fixture.archived = [workspace("/repo/old")];
    fixture.localLink = false;
    expect(openOn(chat("/repo/old"))()).toEqual(["Copy concise transcript", "Copy full transcript"]);

    fixture.live = [workspace("/repo/w")];
    fixture.localLink = true;
    expect(openOn(chat("/repo/w", { archived: true }))()).toEqual(["Copy concise transcript", "Copy full transcript"]);

    fixture.live = [workspace(CLOUD)];
    fixture.cloudChat = false;
    expect(openOn(chat(CLOUD))()).toEqual(["Mark as unread", "Fork to new tab", "Copy concise transcript", "Copy full transcript"]);
  });

  it("marks a live Local or cloud session unread, or forks it through its latest finished turn", () => {
    for (const folder of ["/repo/w", CLOUD]) {
      vi.clearAllMocks();
      fixture.live = [workspace(folder)];
      openOn(chat(folder));
      choose("Mark as unread");
      expect(actions.markUnread).toHaveBeenCalledWith("chat-1");
      openOn(chat(folder));
      choose("Fork to new tab");
      expect(actions.fork).toHaveBeenCalledWith(expect.objectContaining({ id: "chat-1", folder }));
    }
  });

  it("offers Fork disabled before a turn finishes, and no Mark as unread on an unread session", () => {
    fixture.live = [workspace("/repo/w")];
    fixture.forkable = false;
    fixture.unread = true;
    expect(openOn(chat("/repo/w"))()).toEqual(["Fork to new tab", "Copy concise transcript", "Copy full transcript", "Copy link"]);
    const fork = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((node) => node.textContent === "Fork to new tab")!;
    expect(fork.getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps a reader's, an archived workspace's and a terminal's menu to copying", () => {
    fixture.live = [workspace(CLOUD)];
    fixture.reader = true;
    expect(openOn(chat(CLOUD))()).not.toContain("Fork to new tab");
    fixture.reader = false;
    expect(openOn(chat(CLOUD, { kind: "terminal" }))()).not.toContain("Mark as unread");
  });
});
