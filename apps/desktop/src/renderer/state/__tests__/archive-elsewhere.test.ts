// The window's own archive over its bridge, with a computer that answers as #ask says.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => {
  const shown = new Set<unknown>();
  const say = () => vi.fn((_title: unknown, options?: { id?: unknown }) => { if (options?.id) shown.add(options.id); });
  return Object.assign(say(), { shown, success: say(), info: say(), error: say(), warning: say(), dismiss: vi.fn((id: unknown) => { shown.delete(id); }), isShown: (id: unknown) => shown.has(id) });
});
vi.mock("../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast }));
vi.mock("../../features/remote-hosts/computers-gate", () => ({ computersActive: () => true, useComputersActive: () => true }));
vi.mock("../../platform/observability/analytics/agent-events", () => ({ trackGitOp: vi.fn() }));

import { createElement, Fragment, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { REMOTE_ARCHIVE_FAILURES, type RemoteArchiveQuestion } from "@zeros/protocol/remote-archive";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../../platform/bridge/remote-host-bridge";
import { gated } from "../../platform/bridge/__tests__/main-gate";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { setRemoteRouter } from "../../platform/bridge/remote-router";
import { workspaceArchive, workspaceRestore } from "../../platform/git";
import { forgetRemoteWorkspaces, openRemoteWorkspace } from "../../features/remote-hosts/open-remote-workspace";
import { registerShellTabsActions } from "../../shell/shell-tabs-actions";
import { archiveWorkspaceWithFeedback, restoreWorkspaceWithFeedback, unarchiveAndOpenWorkspace, useArchiveWorkspace } from "../archive-actions";
import { usePendingWorkspacesStore } from "../pending-workspaces";
import { openRemoteWorkspaceKeys } from "../remote-workspace-catalog";
import { useWorkspaceStore } from "../store";
import { peekArchivedWorkspaces, peekLiveWorkspaceUnion } from "../use-projects";

vi.mock("../../platform/git", async original => ({ ...await original<object>(), workspaceArchive: vi.fn(), workspaceRestore: vi.fn() }));

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WS = "22222222-2222-4222-8222-222222222222", OTHER = "33333333-3333-4333-8333-333333333333", CHAT = "44444444-4444-4444-8444-444444444444", OPERATION = "55555555-5555-4555-8555-555555555555", ME = "66666666-6666-4666-8666-666666666666", PRIYA = "77777777-7777-4777-8777-777777777777";
const key = remoteWorkspaceKey({ hostId: HOST, workspaceId: WS }), CONFIRM = ["a", "b", "c"].map(letter => letter.repeat(64));
const workspace = remoteWorkspaceRow({ hostId: HOST, workspaceId: WS }, { title: "Fix the login", branch: "zeros/fix" });
type Reply = { ok: boolean; reason?: string; error?: { code: string; message: string }; operationId?: string; result?: unknown };

const view = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: { web: ["read", "create-workspace", "edit"] } }, pairing: "a".repeat(32), organizationId: null, ...change,
} as RemoteHostView);

/** A computer with two workspaces. It says that one is gone before it answers. */
function computer(revision = 2) {
  const names = new Map([[WS, "Fix the login"], [OTHER, "Other"]]), archived = new Map<string, number>();
  let asks: RemoteArchiveQuestion[] = [], hold: Promise<void> | undefined, fails: Reply | undefined, lost: Reply | undefined, extra: object = {}, restored: object = {}, sharing: object | undefined;
  const row = (workspaceId: string) => ({
    workspaceId, branch: "zeros/fix", title: names.get(workspaceId)!, status: "ready", repository: { repositoryId: "web", name: "web" }, mayArchive: true,
    ...(sharing && { access: { accessRevision: "r1", owner: { accountId: ME, name: "Ada" }, ...sharing } }),
  });
  const read = vi.fn(async (_host: string, operation: string, destination: { workspaceId?: string } | undefined, params: { archived?: true }): Promise<Reply> => {
    const id = destination?.workspaceId ?? "";
    if (operation !== "workspace.list" && archived.has(id)) return { ok: false, reason: "unknown-workspace" };
    if (operation === "workspace.list") return { ok: true, result: {
      workspaces: [...names.keys()].filter(id => !archived.has(id)).map(id => { const { mayArchive, ...rest } = row(id); return params.archived ? { ...rest, mayArchive } : rest; }),
      ...(params.archived && { archived: [...archived].map(([id, archivedAt]) => ({ workspaceId: id, branch: "zeros/fix", title: names.get(id)!, repository: row(id).repository, archivedAt, mayRestore: true })) }),
    } };
    if (operation === "workspace.get") { const { mayArchive: _, ...rest } = row(id); return { ok: true, result: rest }; }
    if (operation === "chats.list") return { ok: true, result: { chats: [{ chatId: CHAT, title: "Chat", agentId: "codex", updatedAt: 1 }] } };
    return { ok: false, reason: "not-available" };
  });
  const operate = vi.fn(async (_host: string, operation: string, destination: { workspaceId: string }, params: { confirmed?: string[]; checkOnly?: boolean }): Promise<Reply> => {
    const { workspaceId } = destination;
    if (params.checkOnly) {
      const ask = asks.find(ask => !params.confirmed?.includes(ask.confirm));
      return { ok: true, result: ask ? { workspaceId, ask } : { workspaceId, checked: true } };
    }
    await hold;
    if (fails) return fails;
    if (operation === "workspace.restore") { archived.delete(workspaceId); return { ok: true, result: { workspaceId, branch: "zeros/fix", conflicts: 0, ...restored } }; }
    const ask = asks.find(ask => !params.confirmed?.includes(ask.confirm));
    if (ask) return { ok: true, result: { workspaceId, ask } };
    archived.set(workspaceId, 70);
    bridge.apply({ kind: "access", hostId: HOST, changed: [], removed: [workspaceId] });
    forgetRemoteWorkspaces(target => target.workspaceId !== workspaceId);
    return lost ?? { ok: true, result: { workspaceId, archivedAt: 70, ...extra } };
  });
  const checkStatus = vi.fn(async (): Promise<Reply> => ({ ok: false, reason: "not-connected" }));
  const commands = {
    list: async () => ({ enabled: true, hosts: [view()] }), read, operate, checkStatus, history: async () => ({ ok: true, result: { chats: [], hosts: [] } }), resync: async () => ({ ok: true }),
    open: async (_host: string, workspaceId: string) => archived.has(workspaceId) ? { ok: false, reason: "unknown-workspace" } : { ok: true, result: { scope: {
      placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId, chatId: workspaceId,
      hostId: HOST, profileId: workspaceId, deviceId: workspaceId, grantEpoch: 1, pairingId: "alias", bindingGeneration: 3, accessRevision: "grant-1",
    } } },
    operations: async () => ({ ok: true, result: { operations: ["workspace.archive", "workspace.restore", "workspace.rename", "workspace.get", "chats.list"].map(operation => ({ operation, revision: operation === "workspace.archive" ? revision : 1, state: "available" })) } }),
  } as unknown as RemoteHostCommands;
  const bridge = new RemoteHostBridge({ commands: gated(commands), active: () => true, now: () => 1_000 });
  bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
  setRemoteRouter(bridge);
  bridge.rows.subscribe(() => {});
  return {
    bridge, operate, checkStatus, archived,
    /** `fails`: it did nothing and says so. `lost`: it archived the workspace, and this comes back instead of its answer. */
    set: (next: { asks?: RemoteArchiveQuestion[]; hold?: Promise<void>; fails?: Reply | undefined; lost?: Reply; extra?: object; restored?: object; sharing?: object }) => {
      if (next.asks) asks = next.asks;
      if ("hold" in next) hold = next.hold;
      if ("fails" in next) fails = next.fails;
      lost = next.lost ?? lost;
      extra = next.extra ?? extra; restored = next.restored ?? restored; sharing = next.sharing ?? sharing;
    },
    asked: () => operate.mock.calls.filter(([, , , params]) => !params.checkOnly).map(([, operation, , params]) => [operation, params]),
    listed: () => ({ live: bridge.rows.view().map(row => row.title).sort(), archived: bridge.rows.archived().map(row => row.title) }),
  };
}

const dispatch = useWorkspaceStore.getState().dispatch;
const opened = vi.fn(), reopened = vi.fn(), closed = vi.fn(() => reopened);
beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  vi.clearAllMocks();
  toast.shown.clear();
  registerShellTabsActions({ openWorkspace: (to: { path: string; repoRoot: string }) => {
    opened(to.path);
    dispatch({ type: "OPEN_WORKSPACE", folder: to.path, repoRoot: to.repoRoot, chatId: remoteScopedId({ hostId: HOST, workspaceId: WS }, CHAT) });
    return true;
  }, closeTabsForWorkspace: closed } as unknown as Parameters<typeof registerShellTabsActions>[0]);
});
afterEach(() => {
  forgetRemoteWorkspaces();
  setRemoteRouter(null);
  registerShellTabsActions(null);
  usePendingWorkspacesStore.setState(usePendingWorkspacesStore.getInitialState(), true);
  dispatch({ type: "CLEAR_WORKSPACE_TARGET" });
  expect([vi.mocked(workspaceArchive).mock.calls, vi.mocked(workspaceRestore).mock.calls, peekArchivedWorkspaces(), peekLiveWorkspaceUnion()]).toEqual([[], [], [], []]);
  vi.unstubAllGlobals();
});
const ready = (c: ReturnType<typeof computer>) => vi.waitFor(() => expect(c.bridge.mayChange(key, "workspace.archive")).toBe("yes"));
const action = (call: unknown[]) => (call[1] as { action: { onClick(): void } }).action.onClick();
/** The buttons of a question, by their words. */
function buttons(call: unknown[]): Record<string, () => void> {
  const found: Record<string, () => void> = {};
  const look = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(look);
    const { type, props } = (node ?? {}) as ReactElement<{ children?: ReactNode; onClick?: () => void }>;
    if (type === Fragment) look(props.children);
    else if (props?.onClick) found[String(props.children)] = props.onClick;
  };
  look((call[1] as { actions: ReactNode }).actions);
  return found;
}

it("asks before sending an archive to a computer that cannot check repositories", async () => {
  const c = computer(1);
  await ready(c);
  await archiveWorkspaceWithFeedback(workspace, dispatch);
  expect(c.operate).not.toHaveBeenCalled();
  expect(toast.info.mock.lastCall![0]).toBe("Archive without checking for unsaved work?");
  buttons(toast.info.mock.lastCall!)["Archive anyway"]!();
  await vi.waitFor(() => expect(c.asked()).toEqual([["workspace.archive", {}]]));
});

it("archives a workspace on its computer, shows Undo as soon as the check passes, and \"Undo\" brings it back to where it was", async () => {
  const c = computer();
  await ready(c);
  expect(await openRemoteWorkspace(key)).toBe(true);
  let go!: () => void;
  c.set({ hold: new Promise(resolve => { go = resolve; }) });
  const done = archiveWorkspaceWithFeedback(workspace, dispatch);
  expect(closed).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(c.listed()).toEqual({ live: ["Other"], archived: ["Fix the login"] }));
  expect(closed.mock.calls).toEqual([[key]]);
  expect(toast).toHaveBeenCalledOnce();
  expect(useWorkspaceStore.getState().activeChatId).toBeNull();
  go();
  await done;
  expect(c.asked()).toEqual([["workspace.archive", { details: true }]]);
  await vi.waitFor(() => expect(c.listed()).toEqual({ live: ["Other"], archived: ["Fix the login"] }));
  expect([openRemoteWorkspaceKeys(), usePendingWorkspacesStore.getState().archivingIds]).toEqual([[], {}]);

  action(toast.mock.calls[0]!);
  await vi.waitFor(() => expect(reopened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: key, title: "Fix the login" })));
  expect(c.asked().at(-1)).toEqual(["workspace.restore", {}]);
  expect([c.listed(), openRemoteWorkspaceKeys(), toast.success.mock.calls.map(([title]) => title)]).toEqual([{ live: ["Fix the login", "Other"], archived: [] }, [key], ['Restored "Fix the login"']]);
});

it("lets an \"Undo\" during the archive wait for it, and brings the workspace back after it", async () => {
  const c = computer(), settled = vi.fn();
  await ready(c);
  let go!: () => void;
  c.set({ hold: new Promise(resolve => { go = resolve; }) });
  const done = archiveWorkspaceWithFeedback(workspace, dispatch);
  await vi.waitFor(() => expect(c.asked()).toHaveLength(1));
  void restoreWorkspaceWithFeedback(workspace, { onRestored: () => reopened(undefined) });
  void restoreWorkspaceWithFeedback(workspace, { onSettled: settled });
  // The second press has nothing to add.
  expect(settled).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(c.asked()).toHaveLength(1));
  expect([c.asked().map(([operation]) => operation), c.listed().archived]).toEqual([["workspace.archive"], ["Fix the login"]]);
  go();
  await done;
  await vi.waitFor(() => expect(c.asked().map(([operation]) => operation)).toEqual(["workspace.archive", "workspace.restore"]));
  await vi.waitFor(() => expect(c.listed()).toEqual({ live: ["Fix the login", "Other"], archived: [] }));
  // It wasn't open, so only its tab comes back.
  await vi.waitFor(() => expect(reopened).toHaveBeenCalledExactlyOnceWith(undefined));
  expect([c.archived.size, toast.error.mock.calls]).toEqual([0, []]);
});

it("archives it after all when they press \"Archive\" again while \"Undo\" still waits", async () => {
  const c = computer(), settled = vi.fn();
  await ready(c);
  let go!: () => void;
  c.set({ hold: new Promise(resolve => { go = resolve; }) });
  const done = archiveWorkspaceWithFeedback(workspace, dispatch);
  await vi.waitFor(() => expect(c.asked()).toHaveLength(1));
  void restoreWorkspaceWithFeedback(workspace, { onSettled: settled });
  expect(settled).not.toHaveBeenCalled();
  void archiveWorkspaceWithFeedback(workspace, dispatch);
  // Its row under Archived is no longer on its way back.
  expect(settled).toHaveBeenCalledOnce();
  go();
  await done;
  expect([c.asked(), c.listed(), settled.mock.calls.length]).toEqual([[["workspace.archive", { details: true }]], { live: ["Other"], archived: ["Fix the login"] }, 1]);
});

it("keeps the workspace where it was when an \"Undo\" meets an archive that failed", async () => {
  const c = computer();
  await ready(c);
  await openRemoteWorkspace(key);
  let go!: () => void;
  c.set({ hold: new Promise(resolve => { go = resolve; }), fails: { ok: false, reason: "failed", error: { code: "archive-busy", message: "" } } });
  const done = archiveWorkspaceWithFeedback(workspace, dispatch);
  await vi.waitFor(() => expect(c.asked()).toHaveLength(1));
  void restoreWorkspaceWithFeedback(workspace, { onRestored: result => reopened(result.workspace) });
  go();
  await done;
  expect(c.asked()).toHaveLength(1);
  expect(c.listed()).toEqual({ live: ["Fix the login", "Other"], archived: [] });
  expect([reopened.mock.calls.length, toast.error.mock.calls]).toEqual([1, []]);
});

it.each([
  ["no answer came", { ok: false, reason: "uncertain", operationId: OPERATION }],
  ["that computer started again meanwhile", { ok: false, reason: "outcome-unknown", operationId: OPERATION }],
  ["it couldn't finish", { ok: false, reason: "failed", error: { code: "archive-unfinished", message: "" } }],
  ["this device's rights changed", undefined],
] as [string, Reply | undefined][])("brings the workspace back after an \"Undo\" during the archive also when %s", async (_why, lost) => {
  const c = computer();
  await ready(c);
  await openRemoteWorkspace(key);
  let go!: () => void;
  c.set({ hold: new Promise(resolve => { go = resolve; }), ...(lost && { lost }) });
  const done = archiveWorkspaceWithFeedback(workspace, dispatch);
  await vi.waitFor(() => expect(c.asked()).toHaveLength(1));
  void restoreWorkspaceWithFeedback(workspace, { onRestored: result => reopened(result.workspace) });
  if (!lost) c.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ grant: { repositories: { web: ["read", "edit"] } } } as Partial<RemoteHostView>)] });
  go();
  await done;
  await vi.waitFor(() => expect(c.asked().map(([operation]) => operation)).toEqual(["workspace.archive", "workspace.restore"]));
  await vi.waitFor(() => expect(c.listed()).toEqual({ live: ["Fix the login", "Other"], archived: [] }));
  await vi.waitFor(() => expect(reopened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: key })));
  expect([c.archived.size, toast.error.mock.calls]).toEqual([0, []]);
});

it("says that it couldn't bring the workspace back when the computer went away during the archive", async () => {
  const c = computer(), settled = vi.fn();
  await ready(c);
  let go!: () => void;
  c.set({ hold: new Promise(resolve => { go = resolve; }), lost: { ok: false, reason: "uncertain", operationId: OPERATION } });
  const done = archiveWorkspaceWithFeedback(workspace, dispatch);
  await vi.waitFor(() => expect(c.asked()).toHaveLength(1));
  void restoreWorkspaceWithFeedback(workspace, { onSettled: settled });
  c.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
  go();
  await done;
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
  expect(toast.error.mock.calls).toEqual([['Couldn\'t restore "Fix the login"', expect.objectContaining({ description: "Connect to that computer first." })]]);
  expect(c.asked()).toHaveLength(1);
});

it("asks with their name before it stops somebody else's work, and archives after the yes alone", async () => {
  const c = computer();
  await ready(c);
  await openRemoteWorkspace(key);
  c.set({ asks: [{ kind: "people", people: [{ person: { accountId: PRIYA, name: "Priya" }, agent: true }], confirm: CONFIRM[0]! }, { kind: "submodules", names: ["library", "docs"], more: 3, confirm: CONFIRM[1]! }, { kind: "unpushed", confirm: CONFIRM[2]! }] });
  await archiveWorkspaceWithFeedback(workspace, dispatch);
  expect(toast.info.mock.lastCall).toEqual(["Priya’s agent is working here. Archive anyway?", expect.objectContaining({ id: `archive-question-${key}`, duration: Infinity })]);
  // Until then it stays, and is open where it was.
  expect([c.listed(), reopened.mock.calls.length]).toEqual([{ live: ["Fix the login", "Other"], archived: [] }, 0]);
  buttons(toast.info.mock.lastCall!).Cancel!();
  expect([toast.dismiss.mock.lastCall, c.operate.mock.calls.length]).toEqual([[`archive-question-${key}`], 1]);

  await archiveWorkspaceWithFeedback(workspace, dispatch);
  buttons(toast.info.mock.lastCall!).Archive!();
  await vi.waitFor(() => expect(toast.info.mock.lastCall![0]).toBe("Archive with unsaved work in 5 folders?"));
  buttons(toast.info.mock.lastCall!)["Archive anyway"]!();
  await vi.waitFor(() => expect(toast.info.mock.lastCall).toEqual(["Archive workspace with unpushed commits?", expect.objectContaining({ description: '"Fix the login" has unpushed commits. The archive keeps a recovery snapshot on that computer.' })]));
  expect(Object.keys(buttons(toast.info.mock.lastCall!))).toEqual(["Archive and keep branch", "Archive and delete branch"]);
  buttons(toast.info.mock.lastCall!)["Archive and delete branch"]!();
  await vi.waitFor(() => expect(c.listed().archived).toEqual(["Fix the login"]));
  expect(c.asked().at(-1)).toEqual(["workspace.archive", { details: true, confirmed: CONFIRM }]);
});

it("keeps the branch when they say so", async () => {
  const c = computer();
  await ready(c);
  c.set({ asks: [{ kind: "unpushed", confirm: CONFIRM[2]! }] });
  await archiveWorkspaceWithFeedback(workspace, dispatch);
  buttons(toast.info.mock.lastCall!)["Archive and keep branch"]!();
  await vi.waitFor(() => expect(c.asked().at(-1)).toEqual(["workspace.archive", { details: true, keepBranch: true, confirmed: [CONFIRM[2]] }]));
});

it.each([
  [{ ok: false, reason: "failed", error: { code: "archive-not-yours", message: "" } }, REMOTE_ARCHIVE_FAILURES["archive-not-yours"]],
  [{ ok: false, reason: "failed", error: { code: "archive-locked", message: "" } }, REMOTE_ARCHIVE_FAILURES["archive-locked"]],
  [{ ok: false, reason: "failed", error: { code: "archive-checkout", message: "" } }, REMOTE_ARCHIVE_FAILURES["archive-checkout"]],
  [{ ok: false, reason: "uncertain", operationId: OPERATION }, "No answer came back. The workspace may have been archived."],
  [{ ok: false, reason: "outcome-unknown", operationId: OPERATION }, "No answer came back. The workspace may have been archived."],
] as [Reply, string][])("says why it wasn't archived: %j", async (fails, words) => {
  const c = computer();
  await ready(c);
  c.set({ fails });
  await archiveWorkspaceWithFeedback(workspace, dispatch);
  expect(toast.error.mock.calls).toEqual([["Couldn't archive workspace", expect.objectContaining({ description: words })]]);
  expect(c.listed()).toEqual({ live: ["Fix the login", "Other"], archived: [] });
});

it("doesn't call it failed when this device's rights changed before the answer", async () => {
  const c = computer();
  await ready(c);
  let go!: () => void;
  c.set({ hold: new Promise(resolve => { go = resolve; }) });
  const done = archiveWorkspaceWithFeedback(workspace, dispatch);
  await vi.waitFor(() => expect(c.asked()).toHaveLength(1));
  c.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ grant: { repositories: { web: ["read", "edit"] } } } as Partial<RemoteHostView>)] });
  go();
  await done;
  expect(toast.error.mock.calls).toEqual([["Couldn't archive workspace", expect.objectContaining({ description: "No answer came back. The workspace may have been archived." })]]);
  // Its next list says where it is.
  await vi.waitFor(() => expect(c.listed()).toEqual({ live: ["Other"], archived: ["Fix the login"] }));
});

it("asks a computer that is still at it how it went, until it is done", async () => {
  vi.useFakeTimers();
  try {
    const c = computer();
    await vi.advanceTimersByTimeAsync(0);
    await ready(c);
    c.set({ fails: { ok: false, reason: "uncertain", operationId: OPERATION } });
    c.checkStatus.mockResolvedValueOnce({ ok: true, result: { state: "accepted" } }).mockResolvedValueOnce({ ok: true, result: { state: "succeeded", result: { workspaceId: WS, archivedAt: 90 } } });
    const done = archiveWorkspaceWithFeedback(workspace, dispatch);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect([c.checkStatus.mock.calls.length, c.listed().archived, toast.error.mock.calls]).toEqual([2, ["Fix the login"], []]);
  } finally { vi.useRealTimers(); }
});

it.each([["failed", 'Archive script failed for "Fix the login"', undefined], ["not-allowed", 'The archive script didn\'t run for "Fix the login"', { description: "You can't run scripts in that workspace." }]])("says that the archive script %s", async (script, title, more) => {
  const c = computer();
  await ready(c);
  c.set({ extra: { script } });
  await archiveWorkspaceWithFeedback(workspace, dispatch);
  expect(toast.warning.mock.calls).toEqual([[title, more]]);
});

it("brings back an archived one and opens it, and says what isn't as it was", async () => {
  const c = computer(), away = { ...workspace, archivedAt: 70 };
  await ready(c);
  await archiveWorkspaceWithFeedback(workspace, dispatch);
  c.set({ restored: { branch: "zeros/fix-2", branchWas: "in-use", conflicts: 2 } });
  unarchiveAndOpenWorkspace(away);
  await vi.waitFor(() => expect(opened).toHaveBeenCalledExactlyOnceWith(key));
  expect(openRemoteWorkspaceKeys()).toEqual([key]);
  expect(toast.warning.mock.calls).toEqual([['Restored "Fix the login" with conflicts', { description: "2 file(s) have conflict markers — resolve them in the worktree. Branch \"zeros/fix\" is in use in another workspace there, so this one is on a new branch \"zeros/fix-2\"." }]]);

  await archiveWorkspaceWithFeedback(workspace, dispatch);
  c.set({ fails: { ok: false, reason: "workspace-limit" } });
  await restoreWorkspaceWithFeedback(away);
  expect(toast.error.mock.calls).toEqual([['Couldn\'t restore "Fix the login"', expect.objectContaining({ description: "You have reached the number of workspaces you can have in this project on this computer." })]]);
  expect(c.listed().archived).toEqual(["Fix the login"]);
});

it("asks before it stops this person's own agent, and leaves the question to a computer where others use the workspace too", async () => {
  const c = computer();
  await ready(c);
  let archive!: ReturnType<typeof useArchiveWorkspace>;
  const Probe = () => { archive = useArchiveWorkspace(); return null; };
  renderToStaticMarkup(createElement(Probe));
  const works = vi.spyOn(c.bridge, "activity").mockReturnValue("working");
  await archive(workspace);
  expect([toast.info.mock.lastCall![0], c.operate.mock.calls.length]).toEqual(["An agent is still working. Stop it and archive?", 0]);
  buttons(toast.info.mock.lastCall!)["Stop and archive"]!();
  await vi.waitFor(() => expect(c.listed().archived).toEqual(["Fix the login"]));

  c.archived.clear();
  c.set({ sharing: { visibility: "shared" } });
  c.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
  c.bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
  await vi.waitFor(() => expect(c.bridge.rows.view().find(row => row.key === key)?.access?.visibility).toBe("shared"));
  await ready(c);
  toast.info.mockClear();
  await archive(workspace);
  expect([works.mock.calls.length > 0, toast.info.mock.calls, c.listed().archived]).toEqual([true, [], ["Fix the login"]]);
});
