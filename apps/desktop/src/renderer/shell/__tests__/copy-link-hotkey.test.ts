// @vitest-environment jsdom
// ⌃⌘C copies the active chat's link, or the workspace's, by the menus' rules.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ local: vi.fn(), cloudChat: vi.fn(), cloudWorkspace: vi.fn(), git: vi.fn() }));
vi.mock("../../state/local-link-actions", () => ({
  copyLocalLink: mocks.local,
  useCanCopyLocalLink: (row: Workspace | null) => !!row && !row.path.startsWith("cloud://"),
}));
vi.mock("../../state/cloud-workspace-link-actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/cloud-workspace-link-actions")>()),
  copyCloudChatLink: mocks.cloudChat,
  copyCloudWorkspaceLink: mocks.cloudWorkspace,
  useCanCopyCloudChatLink: (row: Workspace | null) => !!row?.path.startsWith("cloud://"),
  useCanCopyCloudWorkspaceLink: (row: Workspace | null) => !!row?.path.startsWith("cloud://"),
}));
vi.mock("../pr/git-shortcuts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pr/git-shortcuts")>()),
  runGitShortcut: mocks.git,
}));

import type { Workspace } from "../../platform/git";
import { useWorkspaceStore, type ChatThread } from "../../state/store";
import { copyLinkTarget, useCopyLinkHotkey } from "../use-copy-link-hotkey";
import { useGitShortcutKeys } from "../use-git-shortcut-keys";
import { workspaceCopyId } from "../conversation/workspace-link-actions";

const org = "5d2f8c1a-3b7e-4f90-a6d4-9c1e2b7f8a35";
const ws = "8b0c5a4e-2f61-4d7a-9e3c-1a2b3c4d5e6f";
const session = "7e2b720c-ab56-441d-b189-6e7d1eb7a628";
const local = { id: "ws_local", path: "/repo/.zeros/w-1", number: 1 } as Workspace;
const cloud = { id: "cloud-row", path: `cloud://${org}/${ws}`, number: 310 } as Workspace;
const chat = (id: string, folder: string, extra: Partial<ChatThread> = {}) =>
  ({ id, folder, title: id, ...extra }) as ChatThread;
const all = { local: true, cloudChat: true, cloudWorkspace: true };

describe("copyLinkTarget", () => {
  it("copies the active Local chat, else the workspace", () => {
    const row = chat("chat-1", "/repo/.zeros/w-1");
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [row] }, local, all)).toEqual({ kind: "chat", chatId: "chat-1" });
    expect(copyLinkTarget({ activeChatId: null, chats: [row] }, local, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [{ ...row, kind: "terminal" }] }, local, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [chat("chat-1", "/elsewhere")] }, local, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [row] }, local, { ...all, local: false })).toBeNull();
  });

  it("copies the active cloud chat, and nothing when the chat has no link yet", () => {
    const id = `cloud:${org}:${ws}:${session}`;
    const row = chat(id, cloud.path);
    expect(copyLinkTarget({ activeChatId: id, chats: [row] }, cloud, all)).toEqual({ kind: "chat", chatId: id });
    expect(copyLinkTarget({ activeChatId: id, chats: [row] }, cloud, { ...all, cloudChat: false })).toBeNull();
    expect(copyLinkTarget({ activeChatId: null, chats: [row] }, cloud, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: null, chats: [] }, cloud, { ...all, cloudWorkspace: false })).toBeNull();
  });
});

describe("⌃⌘C beside the Git keys", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root: Root;
  let host: HTMLDivElement;
  // As AppShell mounts them: the Git keys first, then Copy link.
  function Shell({ workspace, repository }: { workspace: Workspace | null; repository: boolean }) {
    useGitShortcutKeys(workspace && repository ? { workspace, originUrl: "git@github.com:acme/app.git" } : null);
    useCopyLinkHotkey(workspace, true);
    return createElement("div", null, createElement("textarea"), createElement("p", null, "An answer"));
  }
  const show = (workspace: Workspace | null, repository = true) =>
    act(() => root.render(createElement(Shell, { workspace, repository })));
  const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const event = new KeyboardEvent("keydown", { key: "c", code: "KeyC", metaKey: true, bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(event); });
    return event;
  };
  const copyLink = { ctrlKey: true };

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    useWorkspaceStore.setState({ activePage: "workspace", activeChatId: null, chats: [] });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("copies the link in a workspace with a repository, and ⇧⌘C still shows uncommitted changes", () => {
    show(local);
    expect(press(copyLink).defaultPrevented).toBe(true);
    expect(mocks.local.mock.calls).toEqual([[local]]);
    expect(mocks.git).not.toHaveBeenCalled();

    press({ key: "C", shiftKey: true });
    expect(mocks.git).toHaveBeenCalledExactlyOnceWith("show-uncommitted", expect.objectContaining({ workspace: local }));
    expect(mocks.local).toHaveBeenCalledOnce();
  });

  it("copies the open chat's link from Local, then cloud, then Local again", () => {
    const cloudId = `cloud:${org}:${ws}:${session}`;
    const chats = [chat("chat-1", local.path), chat(cloudId, cloud.path)];
    for (const [workspace, activeChatId] of [[local, "chat-1"], [cloud, cloudId], [local, "chat-1"]] as const) {
      act(() => useWorkspaceStore.setState({ activeChatId, chats }));
      show(workspace);
      press(copyLink);
    }
    expect(mocks.local.mock.calls).toEqual([[local, "chat-1"], [local, "chat-1"]]);
    expect(mocks.cloudChat.mock.calls).toEqual([[cloud, cloudId]]);
  });

  it("copies from the message box and with text selected: the keys type and copy nothing else", () => {
    show(local);
    const box = host.querySelector("textarea")!;
    box.focus();
    press(copyLink, box);
    expect(mocks.local).toHaveBeenCalledTimes(1);

    window.getSelection()!.selectAllChildren(host.querySelector("p")!);
    press(copyLink);
    expect(mocks.local).toHaveBeenCalledTimes(2);
  });

  it("leaves held keys, other chords and a key someone else took alone", () => {
    show(local, false);
    for (const init of [{ ...copyLink, repeat: true }, { ...copyLink, altKey: true }, { ...copyLink, shiftKey: true }, { ...copyLink, metaKey: false },
      { ...copyLink, isComposing: true }, { ...copyLink, key: "v", code: "KeyV" }, {}, { key: "C", shiftKey: true }]) {
      expect(press(init).defaultPrevented).toBe(false);
    }
    const take = (event: Event) => event.preventDefault();
    document.body.addEventListener("keydown", take);
    press(copyLink);
    document.body.removeEventListener("keydown", take);
    expect(mocks.local).not.toHaveBeenCalled();
  });

  it("leaves the keys alone where there is no link to copy", () => {
    show(null);
    expect(press(copyLink).defaultPrevented).toBe(false);
    expect(mocks.local).not.toHaveBeenCalled();
  });
});

describe("workspaceCopyId", () => {
  it("is the cloud workspace's id or a managed Local workspace's id", () => {
    expect(workspaceCopyId(cloud)).toBe(ws);
    expect(workspaceCopyId(local)).toBe("ws_local");
    expect(workspaceCopyId({ id: "local-main", path: "/repo" })).toBeNull();
    expect(workspaceCopyId({ id: "x", path: `cloud://${org}/${ws}/sub` })).toBeNull();
    expect(workspaceCopyId(null)).toBeNull();
  });
});
