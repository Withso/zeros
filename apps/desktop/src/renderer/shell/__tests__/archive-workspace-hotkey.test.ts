// @vitest-environment jsdom
// ⇧⌘A archives the open workspace through the menu's own archive.
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn(), isShown: vi.fn(() => false) }),
  mayChange: vi.fn((): "yes" | "not-connected" | null => "yes"),
  archiveThere: vi.fn((): Promise<never> => new Promise(() => {})),
  projects: [{ id: "project", name: "Repo", repoRoot: "/repo", repoSlug: "repo", originUrl: null, addedAt: 1 }],
}));
vi.mock("../../shared/ui/primitives/elements", async (original) => ({ ...(await original<object>()), toast: mocks.toast }));
vi.mock("../../platform/observability/analytics/agent-events", () => ({ trackGitOp: vi.fn() }));
vi.mock("../../platform/git", async (original) => ({ ...(await original<object>()), workspaceArchiveCheck: vi.fn(async () => {}), workspaceArchive: vi.fn(() => new Promise(() => {})) }));
vi.mock("../../platform/bridge/remote-host-bridge", async (original) => ({
  ...(await original<object>()),
  activeRemoteHostBridge: () => ({ mayChange: mocks.mayChange, archiveWorkspace: mocks.archiveThere, activity: () => null, rows: { subscribe: () => () => {}, view: () => [] } }),
}));
vi.mock("../../state/projects-store", async (original) => ({ ...(await original<object>()), loadProjects: () => mocks.projects }));

import { useSessionsStore } from "../../features/agent/sessions-store";
import { cloudV2Document, CloudV2WorkspaceSchema } from "../../platform/cloud-v2";
import { workspaceArchive, workspaceArchiveCheck, type Workspace } from "../../platform/git";
import { clearCloudWorkspaceCatalog, restoreCloudWorkspaceCatalog } from "../../state/cloud-workspace-catalog";
import { beginWorkspaceArchive, beginWorkspaceModeSwitch, finishWorkspaceModeSwitch, revertWorkspaceArchivePresentation, usePendingWorkspacesStore } from "../../state/pending-workspaces";
import { selectActiveFolder, useWorkspaceStore } from "../../state/store";
import { findWorkspaceForFolder } from "../../state/workspace-resolution";
import { setWorkspaceRowsForTesting } from "../../state/use-projects";
import { useArchiveWorkspaceHotkey } from "../use-archive-workspace-hotkey";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "44444444-4444-4444-8444-444444444444";
const CLOUD_ID = "22222222-2222-4222-8222-222222222222";
const CLOUD = `cloud://${ORG}/${CLOUD_ID}`;
const REMOTE = remoteWorkspaceKey({ hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: CLOUD_ID });
const row = (id: string, extra: Partial<Workspace> = {}): Workspace => ({
  id, repoSlug: "repo", repoRoot: "/repo", path: `/repo/worktrees/${id}`, branch: `zeros/${id}`, baseBranch: "main", status: "in-progress",
  createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null, present: true, ...extra,
});
/** An archive stays in flight for its workspace, so each test opens its own. */
let opened = 0;
const fresh = (extra: Partial<Workspace> = {}) => row(`open-${++opened}`, extra);
const cloudRow = row(CLOUD_ID, { path: CLOUD, placement: "cloud", organizationId: ORG });
const seedCloud = (extra: Record<string, unknown> = {}) => restoreCloudWorkspaceCatalog([cloudV2Document(CloudV2WorkspaceSchema.parse({
  id: CLOUD_ID, organizationId: ORG, creatorUserId: USER, name: "cloud-one", repository: "example/cloud-one", branch: "zeros/cloud-one", baseBranch: "main",
  state: "stopped", errorCode: null, archivedAt: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] }, ...extra }))]);

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  mocks.mayChange.mockReturnValue("yes");
  usePendingWorkspacesStore.setState(usePendingWorkspacesStore.getInitialState(), true);
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  useSessionsStore.setState(useSessionsStore.getInitialState(), true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  clearCloudWorkspaceCatalog();
  setWorkspaceRowsForTesting("repo", []);
  vi.unstubAllGlobals();
});

/** The window with these workspaces and the first one open; the key follows whichever is open. */
function open(...workspaces: Workspace[]): void {
  setWorkspaceRowsForTesting("repo", workspaces);
  useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: workspaces[0]!.path, repoRoot: "/repo", chatId: null });
  function Shell() {
    const state = useWorkspaceStore();
    useArchiveWorkspaceHotkey(findWorkspaceForFolder(selectActiveFolder(state), workspaces), state.activePage === "workspace");
    return createElement("textarea");
  }
  act(() => root.render(createElement(Shell)));
}
function press(init: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", metaKey: true, shiftKey: true, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}
const archived = () => vi.mocked(workspaceArchive).mock.calls.map(([request]) => request.workspaceId);

describe("⇧⌘A", () => {
  it.each([
    ["a Personal Local workspace", fresh({ placement: "local", organizationId: null })],
    ["an organization's older Local workspace", fresh({ placement: "local", organizationId: ORG })],
    ["a Design workspace", fresh({ kind: "design" })],
    ["a cloud workspace", cloudRow],
  ])("archives %s and says so with Undo", async (_name, workspace) => {
    if (workspace === cloudRow) seedCloud();
    open(workspace);
    vi.mocked(workspaceArchive).mockResolvedValueOnce({ archivedAt: 1, stashRef: null, archiveSnapshot: null });
    await act(async () => {
      expect(press().defaultPrevented).toBe(true);
      if (workspace !== cloudRow) expect(mocks.toast).not.toHaveBeenCalled();
    });
    expect(archived()).toEqual([workspace.id]);
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/^Archived "/), expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }));
  });

  it("keeps the workspace open and waits for the archive check before offering Undo", async () => {
    const workspace = fresh();
    open(workspace);
    let finish!: () => void;
    vi.mocked(workspaceArchiveCheck).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    press();
    expect(archived()).toEqual([]);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(workspace.path);
    await act(async () => finish());
    expect(archived()).toEqual([workspace.id]);
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it("archives a workspace on another computer only while that computer takes it", () => {
    const workspace = row(REMOTE, { path: REMOTE, placement: "remote" });
    open(workspace);
    mocks.mayChange.mockReturnValue("not-connected");
    press();
    mocks.mayChange.mockReturnValue(null);
    press();
    expect(mocks.archiveThere).not.toHaveBeenCalled();
    mocks.mayChange.mockReturnValue("yes");
    press();
    expect(mocks.mayChange).toHaveBeenLastCalledWith(REMOTE, "workspace.archive");
    expect(mocks.archiveThere).toHaveBeenCalledOnce();
  });

  it("takes one workspace for one press, however long the key is held", async () => {
    const [first, next] = [fresh(), fresh()];
    open(first, next);
    await act(async () => {
      press();
      useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: next.path, repoRoot: "/repo", chatId: null });
      for (let repeats = 0; repeats < 20; repeats++) expect(press({ repeat: true }).defaultPrevented).toBe(true);
    });
    expect(archived()).toEqual([first.id]);
    await act(async () => { press(); });
    expect(archived()).toEqual([first.id, next.id]);
  });

  it("asks first while an agent works there", () => {
    const workspace = fresh();
    useWorkspaceStore.setState({ chats: [{ id: "chat", folder: workspace.path, title: "chat", agentId: "claude", createdAt: 1, updatedAt: 1 }] as never });
    useSessionsStore.setState({ pendingLocalTurns: { chat: "turn" } });
    open(workspace);
    press();
    expect(mocks.toast.info).toHaveBeenCalledWith("An agent is still working. Stop it and archive?", expect.anything());
    expect(archived()).toEqual([]);
  });

  it("works from a text field, and on a layout with other letters", async () => {
    const [first, second] = [fresh(), fresh()];
    open(first);
    await act(async () => { press({}, host.querySelector("textarea")!); });
    expect(archived()).toEqual([first.id]);
    open(second);
    await act(async () => { press({ key: "Ф" }); });
    expect(archived()).toEqual([first.id, second.id]);
  });

  it.each<[string, KeyboardEventInit]>([
    ["⌘A, which selects all", { shiftKey: false }],
    ["⌃⇧A, which selects to the start of the line", { metaKey: false, ctrlKey: true }],
    ["⇧A", { metaKey: false }],
    ["⌥⇧⌘A", { altKey: true }],
    ["⌃⇧⌘A", { ctrlKey: true }],
    ["⇧⌘ and another letter", { key: "s", code: "KeyS" }],
    ["a key that a text is composed with", { isComposing: true }],
  ])("leaves %s alone", (_name, init) => {
    open(fresh());
    expect(press(init).defaultPrevented).toBe(false);
    expect(archived()).toEqual([]);
  });

  it("does nothing on Home, in the project's own folder, or where the menu has no Archive", () => {
    const quiet = () => { expect(press().defaultPrevented).toBe(false); expect(archived()).toEqual([]); };
    open(row("local:repo", { path: "/repo" }));
    quiet();
    open(row("old", { archivedAt: 5 }));
    quiet();
    open(row("gone", { present: false }));
    quiet();
    open(fresh());
    act(() => useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" }));
    quiet();
    for (const readOnly of [true, false]) {
      seedCloud({ teamSharing: 1, createdByUserId: USER, viewerRole: "member", readOnly, canManage: false, following: true, pinned: false });
      open(cloudRow);
      quiet();
    }
  });

  it("does nothing while the workspace is being archived or switches between Code and Design, and works after an undo", async () => {
    const [undone, switching] = [fresh(), fresh()];
    open(undone);
    beginWorkspaceArchive(undone.id, undone);
    expect(press().defaultPrevented).toBe(false);
    revertWorkspaceArchivePresentation(undone.id);
    expect(press().defaultPrevented).toBe(true);
    open(switching);
    const token = beginWorkspaceModeSwitch(switching.id, "design");
    expect(press().defaultPrevented).toBe(false);
    finishWorkspaceModeSwitch(switching.id, token);
    await act(async () => { press(); });
    expect(archived()).toEqual([switching.id]);
  });

  it.each(["dialog", "alertdialog", "menu", "listbox"])("stands down while a %s is open, wherever the focus is", async (role) => {
    const workspace = fresh();
    open(workspace);
    const overlay = document.body.appendChild(document.createElement("div"));
    overlay.setAttribute("role", role);
    // A small window of our own has no state, only the focus.
    expect(press({}, overlay).defaultPrevented).toBe(false);
    overlay.dataset.state = "open";
    expect(press().defaultPrevented).toBe(false);
    overlay.remove();
    await act(async () => { press(); });
    expect(archived()).toEqual([workspace.id]);
  });

  it("stands down behind a picture shown over the whole window", () => {
    open(fresh());
    const picture = document.body.appendChild(document.createElement("div"));
    picture.setAttribute("role", "dialog");
    picture.setAttribute("aria-modal", "true");
    expect(press({}, host.querySelector("textarea")!).defaultPrevented).toBe(false);
    expect(archived()).toEqual([]);
  });

  it("works while a page out of sight keeps its drawer open", async () => {
    const workspace = fresh();
    open(workspace);
    const page = document.body.appendChild(document.createElement("div"));
    page.setAttribute("inert", "");
    page.innerHTML = '<div role="dialog" data-state="open"></div>';
    await act(async () => { press(); });
    expect(archived()).toEqual([workspace.id]);
  });
});
