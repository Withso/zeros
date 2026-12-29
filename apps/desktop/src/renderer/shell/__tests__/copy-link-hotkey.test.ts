// @vitest-environment jsdom
// ⌃⌘C copies the active chat's link, or the workspace's, by the menus' rules.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ local: vi.fn(), cloudChat: vi.fn(), cloudWorkspace: vi.fn(), git: vi.fn(), cloudChatHasLink: true }));
vi.mock("../../state/local-link-actions", () => ({
  copyLocalLink: mocks.local,
  useCanCopyLocalLink: (row: Workspace | null) => !!row && !row.path.startsWith("cloud://"),
}));
vi.mock("../../state/cloud-workspace-link-actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/cloud-workspace-link-actions")>()),
  copyCloudChatLink: mocks.cloudChat,
  copyCloudWorkspaceLink: mocks.cloudWorkspace,
  useCanCopyCloudChatLink: (row: Workspace | null) => mocks.cloudChatHasLink && !!row?.path.startsWith("cloud://"),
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
  const other = { id: "ws_other", path: "/repo/.zeros/w-2", number: 2 } as Workspace;
  const cloudId = `cloud:${org}:${ws}:${session}`;
  type ShellProps = { workspace: Workspace | null; repository?: boolean; enabled?: boolean };
  function Shell({ workspace, repository = true, enabled = true }: ShellProps) {
    useGitShortcutKeys(workspace && repository ? { workspace, originUrl: "git@github.com:acme/app.git" } : null);
    useCopyLinkHotkey(workspace, enabled);
    return createElement("div", null, createElement("textarea"), createElement("p", null, "An answer"));
  }
  const show = (workspace: Workspace | null, props: Omit<ShellProps, "workspace"> = {}) =>
    act(() => root.render(createElement(Shell, { workspace, ...props })));
  const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const event = new KeyboardEvent("keydown", { key: "c", code: "KeyC", metaKey: true, bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(event); });
    return event;
  };
  const copyLink = { ctrlKey: true };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cloudChatHasLink = true;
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

  it("follows the open chat and workspace, across Local and cloud and back", () => {
    const chats = [chat("chat-1", local.path), chat("chat-2", local.path), chat(cloudId, cloud.path)];
    for (const [workspace, activeChatId] of [
      [local, "chat-1"], [local, "chat-2"], [other, null], [local, null], [cloud, cloudId], [cloud, null], [local, "chat-1"],
    ] as const) {
      act(() => useWorkspaceStore.setState({ activeChatId, chats }));
      show(workspace);
      press(copyLink);
    }
    expect(mocks.local.mock.calls).toEqual([[local, "chat-1"], [local, "chat-2"], [other], [local], [local, "chat-1"]]);
    expect(mocks.cloudChat.mock.calls).toEqual([[cloud, cloudId]]);
    expect(mocks.cloudWorkspace.mock.calls).toEqual([[cloud]]);
  });

  it("goes by the letter on Latin keyboards and by the key's place on others", () => {
    show(local);
    press({ ...copyLink, key: "с" });
    expect(mocks.local).toHaveBeenCalledTimes(1);
    press({ ...copyLink, key: "j" });
    expect(mocks.local).toHaveBeenCalledTimes(1);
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
    show(local, { repository: false });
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

  it("leaves the keys alone off the workspace page and where there is no link to copy", () => {
    show(local, { enabled: false });
    expect(press(copyLink).defaultPrevented).toBe(false);
    show(null);
    expect(press(copyLink).defaultPrevented).toBe(false);

    mocks.cloudChatHasLink = false;
    act(() => useWorkspaceStore.setState({ activeChatId: cloudId, chats: [chat(cloudId, cloud.path)] }));
    show(cloud);
    expect(press(copyLink).defaultPrevented).toBe(false);
    for (const copy of [mocks.local, mocks.cloudChat, mocks.cloudWorkspace]) expect(copy).not.toHaveBeenCalled();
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
