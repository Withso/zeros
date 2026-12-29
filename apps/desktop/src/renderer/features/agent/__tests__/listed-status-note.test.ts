// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { CloudV2WorkspaceSchema, cloudV2Document } from "../../../platform/cloud-v2";
import type { Workspace } from "../../../platform/git";
import { chatAwaitingYou } from "../../../shell/next-chat-needs-you";
import { NO_SIGNAL, type SidebarWorkspaceSignal } from "../../../shell/sidebar-view-model";
import { useWorkspaceStatusSignals } from "../../../shell/use-sidebar-workspace-signals";
import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog } from "../../../state/cloud-workspace-catalog";
import type { StatusNote } from "../../../state/status-note";
import { useWorkspaceStore, type ChatThread } from "../../../state/store";
import { listedStatusNoteOf, useStatusNoteOf } from "../chat-status-note";
import { BLANK, useSessionsStore } from "../sessions-store";
import type { AgentSessionState } from "../use-agent-session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const PATH = cloudWorkspaceKey(target), ID = cloudScopedId(target, "chat");
const note: StatusNote = { text: "Which plan should I take?", waiting: true, turnId: "turn-1", at: 50 };
let version = 0;
const list = (statusNote?: object, extra: object = {}) => act(() => acceptCloudWorkspaceDocument(cloudV2Document(CloudV2WorkspaceSchema.parse({
  id: target.workspaceId, organizationId: target.organizationId, creatorUserId: "33333333-3333-4333-8333-333333333333", name: "w", repository: "acme/shop",
  branch: "zeros/w", baseBranch: "main", state: "stopped", errorCode: null, archivedAt: null, createdAt: "2026-10-22T00:00:00Z",
  updatedAt: new Date(Date.UTC(2026, 9, 22) + version++).toISOString(), version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] },
  ...(statusNote ? { statusNote: { ...statusNote, chatId: "chat" } } : {}), ...extra }))));
const chats = (...rows: Partial<ChatThread>[]) => act(() => useWorkspaceStore.setState({
  chats: rows.map(row => ({ id: ID, folder: PATH, title: "Menu", agentId: "claude", createdAt: 1, updatedAt: 1, ...row }) as ChatThread) }));
const slot = (extra: Partial<AgentSessionState>) => act(() => useSessionsStore.getState().setSession(ID, { ...BLANK, agentId: "claude", status: "ready", cwd: PATH, ...extra }));
const reset = () => act(() => { clearCloudWorkspaceCatalog(); useWorkspaceStore.setState({ chats: [] }); useSessionsStore.setState(useSessionsStore.getInitialState()); });
beforeEach(reset);
afterEach(reset);

describe("the status in the list of cloud workspaces", () => {
  it("shows for a chat this Mac hasn't loaded, on its workspace only", () => {
    expect(listedStatusNoteOf(PATH)).toBeNull();
    list(note);
    expect(listedStatusNoteOf(PATH)).toMatchObject(note);
    for (const other of ["/repo", cloudWorkspaceKey({ ...target, workspaceId: "33333333-3333-4333-8333-333333333333" }), `${PATH}/api`]) expect(listedStatusNoteOf(other)).toBeNull();
    list();
    expect(listedStatusNoteOf(PATH)).toBeNull();
  });
  it("shows for a chat this Mac knows only from before the status", () => {
    list(note); chats({ updatedAt: 40 });
    expect(listedStatusNoteOf(PATH)).toMatchObject(note);
    expect([chatAwaitingYou(ID), chatAwaitingYou(cloudScopedId(target, "other"))]).toEqual([true, false]);
    chats({ updatedAt: 40, statusNote: { ...note, turnId: "turn-0", at: 30 } });
    expect(listedStatusNoteOf(PATH)).toMatchObject(note);
  });
  it.each<[string, Partial<ChatThread>]>([
    ["says the same itself", { updatedAt: 40, statusNote: note }],
    ["has a newer one", { updatedAt: 40, statusNote: { ...note, at: 70, waiting: false } }],
    ["went on after it", { updatedAt: 60 }],
    ["is closed", { updatedAt: 40, archived: true }],
  ])("leaves it to the chat's own row when that %s", (_, row) => {
    list(note); chats(row);
    expect(listedStatusNoteOf(PATH)).toBeNull();
  });
  it("goes at once with the next message, a stop and the next turn", () => {
    list(note); chats({ updatedAt: 40 });
    act(() => useSessionsStore.setState({ pendingLocalTurns: { [ID]: "message-2" } }));
    expect(listedStatusNoteOf(PATH)).toBeNull();
    act(() => useSessionsStore.setState({ pendingLocalTurns: {} }));
    expect(listedStatusNoteOf(PATH)).not.toBeNull();
    slot({ lastStopReason: "cancelled" });
    expect(listedStatusNoteOf(PATH)).toBeNull();
    slot({ status: "streaming", foregroundTurnId: "turn-2", activeTurnStartedAt: 45 });
    expect(listedStatusNoteOf(PATH)).toBeNull();
  });
  it("is gone with an archived or a deleted workspace", () => {
    list(note, { archivedAt: "2026-10-23T00:00:00Z" });
    expect(listedStatusNoteOf(PATH)).toBeNull();
    list(note, { state: "deleting" });
    expect(listedStatusNoteOf(PATH)).toBeNull();
  });
});

describe("a workspace's row", () => {
  it("puts it with its chats' own ones, and is drawn again only for its own change", () => {
    const host = document.createElement("div"), root = createRoot(host), other = cloudScopedId(target, "other");
    let drawn = 0, signal: SidebarWorkspaceSignal = NO_SIGNAL;
    const row = { id: "w", path: PATH } as Workspace, rows = [row], signals = () => NO_SIGNAL, ids = [other];
    const Row = () => { drawn++; return createElement("i", null, useStatusNoteOf(ids, PATH)?.text); };
    const List = () => { signal = useWorkspaceStatusSignals(rows, signals)(row); return null; };
    act(() => root.render([createElement(Row, { key: "row" }), createElement(List, { key: "list" })]));
    expect([host.textContent, signal.note]).toEqual(["", undefined]);
    list(note);
    expect([host.textContent, signal.note]).toMatchObject([note.text, note]);
    drawn = 0;
    slot({});
    expect(drawn).toBe(0);
    chats({ id: other, statusNote: { ...note, text: "Shall I merge it?", at: 60 } });
    expect(host.textContent).toBe("Shall I merge it?");
    chats({ id: other, statusNote: { ...note, text: "Shall I merge it?", at: 45 } });
    expect(host.textContent).toBe(note.text);
    act(() => root.unmount());
  });
  it.each(["remote:host:chat", "chat-\ud800"])("is drawn without it when its chat can't be one: %j", chatId => {
    const host = document.createElement("div"), root = createRoot(host);
    const Row = () => createElement("i", null, useStatusNoteOf([ID], PATH)?.text ?? "Asleep");
    chats({ statusNote: { ...note, text: "Shall I merge it?" } });
    list(note, { statusNote: { ...note, at: 90, chatId } });
    act(() => root.render(createElement(Row)));
    expect(host.textContent).toBe("Shall I merge it?");
    act(() => root.unmount());
  });
});
