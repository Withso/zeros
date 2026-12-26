// @vitest-environment jsdom
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";

const mocks = vi.hoisted(() => ({ link: true, archiving: false }));
vi.mock("../../state/local-link-actions", () => ({ copyLocalLink: vi.fn(), useCanCopyLocalLink: () => mocks.link }));
vi.mock("../../state/cloud-workspace-link-actions", () => ({ copyCloudWorkspaceLink: vi.fn(), useCanCopyCloudWorkspaceLink: () => false }));
vi.mock("../../state/pending-workspaces", () => ({ useWorkspaceArchiving: () => mocks.archiving }));
vi.mock("../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn() }));

import { chatUnread, markChatUnread, newestUnreadChatInFolder, resetChatUnreadForTests, setChatsInView } from "../../features/agent/chat-unread";
import { cloudV2Document, CloudV2WorkspaceSchema } from "../../platform/cloud-v2";
import { WorkspaceContextMenu } from "../../shared/ui/workspace-context-menu";
import { setSetting } from "../../platform/settings";
import { clearCloudWorkspaceCatalog, restoreCloudWorkspaceCatalog } from "../../state/cloud-workspace-catalog";
import { useWorkspaceStore } from "../../state/store";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "44444444-4444-4444-8444-444444444444";
const CLOUD_ID = "22222222-2222-4222-8222-222222222222";
const CLOUD = `cloud://${ORG}/${CLOUD_ID}`;
const row = (path: string, extra: Partial<Workspace> = {}): Workspace =>
  ({ id: `ws_${path}`, path, repoRoot: "/repo", repoSlug: "repo", branch: "zeros/a", status: "in-progress", archivedAt: null, present: true, ...extra }) as Workspace;
const chat = (id: string, folder: string, extra: Partial<ChatThread> = {}): ChatThread =>
  ({ id, folder, title: id, agentId: "claude", createdAt: 1, updatedAt: 1, ...extra }) as ChatThread;
const seedCloud = (extra: Record<string, unknown> = {}) => restoreCloudWorkspaceCatalog([cloudV2Document(CloudV2WorkspaceSchema.parse({
  id: CLOUD_ID, organizationId: ORG, creatorUserId: USER, name: "cloud-one", repository: "example/cloud-one", branch: "zeros/cloud-one", baseBranch: "main",
  state: "stopped", errorCode: null, archivedAt: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] }, ...extra }))]);

let host: HTMLDivElement;
let root: Root;
beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(mocks, { link: true, archiving: false });
  localStorage.clear();
  resetChatUnreadForTests();
  clearCloudWorkspaceCatalog();
  useWorkspaceStore.setState({ chats: [], activeChatByFolder: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  clearCloudWorkspaceCatalog();
  vi.unstubAllGlobals();
});

const labels = () => Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent);
function open(workspace: Workspace, props: { onContinue?: () => void } = {}): (string | null)[] {
  act(() => root.render(createElement(WorkspaceContextMenu, { key: Math.random(), workspace, ...props, children: createElement("button", { type: "button" }, "Row") })));
  act(() => { host.querySelector("button")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
  return labels();
}
function mark(workspace: Workspace): void {
  open(workspace);
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((node) => node.textContent === "Mark as unread")!;
  act(() => item.click());
}

describe("Mark as unread in a workspace's menu", () => {
  it.each([
    ["a Personal Local workspace", row("/w", { placement: "local", organizationId: null })],
    ["an organization's older Local workspace", row("/w", { placement: "local", organizationId: ORG })],
    ["a sleeping cloud workspace", row(CLOUD, { id: CLOUD_ID, placement: "cloud", organizationId: ORG })],
  ])("marks the chat that opening %s lands on, right under Set status", (_name, workspace) => {
    if (workspace.path === CLOUD) seedCloud();
    const chats = [chat("viewed", workspace.path), chat("newer", workspace.path, { updatedAt: 9 }), chat("other", "/elsewhere")];
    useWorkspaceStore.setState({ chats, activeChatByFolder: { [workspace.path]: "viewed" } });
    expect(open(workspace, { onContinue: () => {} }).slice(0, 3)).toEqual(["Set status", "Mark as unread", "Continue on new branch"]);
    mark(workspace);
    expect(chats.filter((entry) => chatUnread(entry.id)).map((entry) => entry.id)).toEqual(["viewed"]);
    expect(newestUnreadChatInFolder(chats, workspace.path)).toBe("viewed");
    // Unread already: nothing left to mark.
    expect(open(workspace)).not.toContain("Mark as unread");
    // Opening it shows that chat, which reads it.
    act(() => setChatsInView(["viewed"]));
    expect(chatUnread("viewed")).toBe(false);
    expect(open(workspace)).toContain("Mark as unread");
  });

  it("keeps the mark on the open workspace until it is left and shown again", () => {
    useWorkspaceStore.setState({ chats: [chat("a", "/w")], activeChatByFolder: { "/w": "a" } });
    setChatsInView(["a"]);
    mark(row("/w"));
    setChatsInView(["a"]);
    expect(chatUnread("a")).toBe(true);
    setChatsInView([]);
    setChatsInView(["a"]);
    expect(chatUnread("a")).toBe(false);
  });

  it("never marks a terminal tab, a side chat or a closed chat", () => {
    const last = { "/w": "terminal" };
    const chats = [chat("terminal", "/w", { kind: "terminal", updatedAt: 9 }), chat("side", "/w", { kind: "side", updatedAt: 8 }),
      chat("closed", "/w", { archived: true, updatedAt: 7 })];
    useWorkspaceStore.setState({ chats, activeChatByFolder: last });
    expect(open(row("/w"))).toEqual(["Set status", "Copy link", "Pin", "Move to section"]);
    useWorkspaceStore.setState({ chats: [...chats, chat("older", "/w"), chat("newest", "/w", { updatedAt: 3 })], activeChatByFolder: last });
    mark(row("/w"));
    expect(chatUnread("newest")).toBe(true);
    expect(["terminal", "side", "closed", "older"].filter(chatUnread)).toEqual([]);
  });

  it("is hidden while any chat of the workspace is unread, also one below its folder", () => {
    useWorkspaceStore.setState({ chats: [chat("a", "/w"), chat("below", "/w/app")] });
    markChatUnread("below");
    expect(open(row("/w"))).not.toContain("Mark as unread");
  });

  it("stays for a folder while only a repository inside it is unread, which has its own row", () => {
    setSetting("projects-v1", ["/notes", "/notes/app"].map((repoRoot) => ({ id: repoRoot, name: repoRoot, repoRoot, repoSlug: repoRoot.slice(1), originUrl: null, addedAt: 1, isGitRepository: false })));
    useWorkspaceStore.setState({ chats: [chat("a", "/notes"), chat("inner", "/notes/app")] });
    markChatUnread("inner");
    mark(row("/notes", { id: "local:notes", repoRoot: "/notes" }));
    expect(chatUnread("a")).toBe(true);
  });

  it("sits above Copy link for a plain folder, which has no Set status", () => {
    useWorkspaceStore.setState({ chats: [chat("a", "/notes")] });
    expect(open(row("/notes", { id: "local:notes", repoRoot: "/notes" }))).toEqual(["Mark as unread", "Copy link"]);
  });

  it("is hidden where no chat opens to be read, or none is this person's to mark", () => {
    const computer = remoteWorkspaceKey({ hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "33333333-3333-4333-8333-333333333333" });
    seedCloud({ teamSharing: 1, createdByUserId: USER, viewerRole: "member", readOnly: true, canManage: false,
      following: false, pinned: false, followerIds: [], followerCount: 0 });
    useWorkspaceStore.setState({ chats: [chat("local", "/w"), chat("cloud", CLOUD), chat("computer", computer)] });
    expect(open(row("/w"))).toContain("Mark as unread");
    for (const workspace of [row("/w", { kind: "design" }), row("/w", { archivedAt: 5 }), row("/w", { present: false }),
      row(CLOUD, { id: CLOUD_ID, placement: "cloud" }), row(computer, { placement: "remote" } as Partial<Workspace>)])
      expect(open(workspace), workspace.path).not.toContain("Mark as unread");
    mocks.archiving = true;
    expect(open(row("/w"))).not.toContain("Mark as unread");
  });
});
