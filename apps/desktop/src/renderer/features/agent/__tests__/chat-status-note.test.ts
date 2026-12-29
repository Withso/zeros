// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import type { StatusNote } from "../../../state/status-note";
import { useWorkspaceStore, type ChatThread } from "../../../state/store";
import { agentStatusOf, NO_SIGNAL, type SidebarWorkspaceSignal } from "../../../shell/sidebar-view-model";
import { sidebarRowStatus, sidebarStatusText, SidebarWorkspaceRowMeta } from "../../../shell/sidebar-workspace-row-meta";
import { readSidebarWorkspaceSignals } from "../../../shell/use-sidebar-workspace-signals";
import { dockBadgeCount } from "../../../shell/dock-badge";
import { dashboardAgentStatus } from "../../dashboard/dashboard-agent-status";
import { agentsGroupOf, agentsRowStatus } from "../../../shell/workbench/tabs/agents-tab-model";
import { chatAwaitingYou } from "../../../shell/next-chat-needs-you";
import type { Workspace } from "../../../platform/git";
import { ChatStatusLine } from "../chat-status-line";
import { statusNoteHolds, useStatusNoteOf } from "../chat-status-note";
import { BLANK, useSessionsStore } from "../sessions-store";
import type { AgentSessionState } from "../use-agent-session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const note = (extra: Partial<StatusNote> = {}): StatusNote => ({ text: "Which plan should I take?", waiting: true, turnId: "turn-1", at: 50, ...extra });
const working = (extra: Partial<StatusNote> = {}) => note({ text: "Comparing both plans", waiting: false, ...extra });
const slot = (extra: Partial<AgentSessionState> = {}): AgentSessionState => ({ ...BLANK, agentId: "claude", status: "ready", ...extra });
const running = (extra: Partial<AgentSessionState> = {}) => slot({ status: "streaming", foregroundTurnId: "turn-1", activeTurnStartedAt: 40, ...extra });

describe("whether a status still holds", () => {
  it("keeps what waits for the person, also after a restart and with the machine asleep", () => {
    expect(statusNoteHolds(note(), {})).toBe(true);
    expect(statusNoteHolds(note(), { slot: slot({ foregroundTurnId: "turn-1" }) })).toBe(true);
    expect(statusNoteHolds(note(), { slot: running() })).toBe(true);
  });
  it("shows what the agent does only while it works, here or on another Mac", () => {
    expect(statusNoteHolds(working(), { slot: running() })).toBe(true);
    expect(statusNoteHolds(working(), { live: { state: "working", startedAt: 40 } })).toBe(true);
    expect(statusNoteHolds(working(), { slot: slot() })).toBe(false);
    expect(statusNoteHolds(working(), {})).toBe(false);
  });
  it.each<[string, Parameters<typeof statusNoteHolds>[1]]>([
    ["the next turn runs", { slot: running({ foregroundTurnId: "turn-2" }) }],
    ["a turn began after it", { slot: running({ foregroundTurnId: null, activeTurnStartedAt: 60 }) }],
    ["another Mac's turn began after it", { live: { state: "working", startedAt: 60 } }],
    ["another Mac's message waits", { live: { state: "queued" } }],
    ["a message just left", { slot: slot(), pendingTurnId: "message-2" }],
    ["a message waits for the machine", { slot: slot({ cloudPromptPending: true }) }],
    ["the person stops the turn", { slot: running(), cancelling: true }],
    ["the turn was stopped", { slot: slot({ lastStopReason: "cancelled" }) }],
    ["the turn failed", { slot: slot({ turnFailed: true }) }],
    ["the turn failed on another Mac", { live: { state: "failed" } }],
  ])("ends at once when %s", (_, now) => { expect(statusNoteHolds(note(), now)).toBe(false); });
  it("knows the same turn by its number, whatever the two clocks say", () => {
    // `at` is the machine's clock, the turn's start can be this Mac's.
    expect(statusNoteHolds(note(), { slot: running({ activeTurnStartedAt: 60 }) })).toBe(true);
    expect(statusNoteHolds(working(), { slot: running({ activeTurnStartedAt: 60 }) })).toBe(true);
    // Another Mac's turn has no number here: a turn that ended on this Mac proves nothing about it.
    expect(statusNoteHolds(note(), { slot: slot({ foregroundTurnId: "turn-1" }), live: { state: "working", startedAt: 60 } })).toBe(false);
  });
  it("lets a stuck agent's status, which has no turn, go with the next one", () => {
    expect(statusNoteHolds(note({ turnId: null }), { slot: running() })).toBe(true);
    expect(statusNoteHolds(note({ turnId: null }), { slot: running({ foregroundTurnId: "turn-2", activeTurnStartedAt: 60 }) })).toBe(false);
  });
});

describe("the row's status", () => {
  const args = { archiving: false, setupFailed: false, cloudStatus: null, awaiting: null, working: false, unread: false } as const;
  it("is exactly as before without one", () => {
    for (const state of [args, { ...args, working: true }, { ...args, unread: true }, { ...args, cloudStatus: "stopped" }, { ...args, awaiting: "input" as const }])
      expect(sidebarRowStatus({ ...state, note: null })).toEqual(sidebarRowStatus(state));
    expect(sidebarRowStatus({ ...args, working: true })).toEqual({ label: "Working", tone: "working" });
  });
  it("puts what waits before Done, Asleep, Waking and Working, and after a real question or failure", () => {
    const own = { label: "Which plan should I take?", tone: "attention", prefix: "Waits for you" };
    for (const state of [args, { ...args, unread: true }, { ...args, working: true }, { ...args, cloudStatus: "stopped" }, { ...args, cloudStatus: "waking" }])
      expect(sidebarRowStatus({ ...state, note: note() })).toEqual(own);
    expect(sidebarRowStatus({ ...args, awaiting: "plan", note: note() })?.label).toBe("Plan ready");
    expect(sidebarRowStatus({ ...args, setupFailed: true, note: note() })?.label).toBe("Setup failed");
    expect(sidebarRowStatus({ ...args, cloudStatus: "error", note: note() })?.label).toBe("Cloud error");
  });
  it("puts what it does in the place of Working only", () => {
    expect(sidebarRowStatus({ ...args, working: true, note: working() })).toEqual({ label: "Comparing both plans", tone: "working", prefix: "Working" });
    expect(sidebarRowStatus({ ...args, working: true, compacting: true, note: working() })?.label).toBe("Compacting");
    expect(sidebarRowStatus({ ...args, unread: true, note: working() })?.label).toBe("Done");
  });
  it("says without the colour that it waits", () => { expect(sidebarStatusText(sidebarRowStatus({ ...args, note: note() })!)).toBe("Waits for you: Which plan should I take?"); });
  it("counts as needing the person in the filter, on Home, in the Agents tab and on the Dock", () => {
    const row = { id: "w", path: "/repo" } as Workspace, waits: SidebarWorkspaceSignal = { ...NO_SIGNAL, note: note() }, works: SidebarWorkspaceSignal = { ...NO_SIGNAL, working: true, note: working() };
    expect([agentStatusOf(row, waits), agentStatusOf(row, works), agentStatusOf(row, NO_SIGNAL)]).toEqual(["needs-you", "working", "idle"]);
    expect([dockBadgeCount([row], () => waits), dockBadgeCount([row], () => works)]).toEqual([1, 0]);
    expect(dashboardAgentStatus(waits)?.tone).toBe("attention");
    expect(agentsGroupOf({ status: "idle", unread: false, note: note() })).toBe("needs-you");
    expect(agentsRowStatus({ status: "running", unread: false, note: working() })?.label).toBe("Comparing both plans");
    expect(agentsRowStatus({ status: "idle", unread: false, archived: true, note: note() })).toBeNull();
  });
});

describe.each([["Local", "/repo", "chat"], ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
  cloudScopedId({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" }, "chat")]])("on screen in %s", (_, folder, id) => {
  let host: HTMLDivElement, root: Root;
  const chat = (extra: Partial<ChatThread> = {}) => ({ id, folder, title: "Menu", agentId: "claude", createdAt: 1, updatedAt: 1, ...extra }) as ChatThread;
  const chats = (...list: ChatThread[]) => act(() => useWorkspaceStore.setState({ chats: list }));
  const line = () => host.querySelector("[data-chat-status-line]");
  beforeEach(() => { host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); useWorkspaceStore.setState({ chats: [] }); useSessionsStore.setState(useSessionsStore.getInitialState()); });

  it("is the chat's last line and goes with the next message", () => {
    chats(chat());
    act(() => root.render(createElement(ChatStatusLine, { chatId: id })));
    expect(host.innerHTML).toBe("");
    chats(chat({ statusNote: note() }));
    expect(line()?.textContent).toBe("Waits for you: Which plan should I take?");
    act(() => useSessionsStore.setState({ pendingLocalTurns: { [id]: "message-2" } }));
    expect(host.innerHTML).toBe("");
  });

  it("turns grey and says what it does while it works", () => {
    chats(chat({ statusNote: working() }));
    act(() => root.render(createElement(ChatStatusLine, { chatId: id })));
    expect(host.innerHTML).toBe("");
    act(() => useSessionsStore.getState().setSession(id, running({ cwd: folder })));
    expect(line()?.getAttribute("data-chat-status-line")).toBe("working");
    expect(line()?.textContent).toBe("Comparing both plans");
  });

  it("reaches the workspace's signal and the next chat that needs the person, but not from a closed chat", () => {
    const ids = new Map([["w", [id]]]), read = () => readSidebarWorkspaceSignals(ids, ids, new Map())("w");
    chats(chat());
    expect(read()).toEqual(NO_SIGNAL);
    chats(chat({ statusNote: note() }));
    expect(read()).toEqual({ ...NO_SIGNAL, note: note() });
    expect(chatAwaitingYou(id)).toBe(true);
    chats(chat({ statusNote: note(), archived: true }));
    expect(read()).toEqual(NO_SIGNAL);
    expect(chatAwaitingYou(id)).toBe(false);
  });

  it("is worked out once for each change, however many rows ask", () => {
    let asked = 0;
    const counted = { ...note(), get at() { asked++; return 50; } }, rows = Array.from({ length: 30 }, (_, index) => index ? `${id}-${index}` : id);
    const drawn = rows.map(() => 0);
    const Row = ({ index }: { index: number }) => { drawn[index]!++; return createElement("i", null, useStatusNoteOf([rows[index]!])?.text); };
    chats(chat({ statusNote: counted }), ...rows.slice(1).map(row => chat({ id: row })));
    act(() => root.render(rows.map((row, index) => createElement(Row, { key: row, index }))));
    expect(host.textContent).toBe("Which plan should I take?");
    asked = 0; drawn.fill(0);
    act(() => useSessionsStore.getState().setSession(id, slot({ cwd: folder })));
    expect([asked, drawn.filter(Boolean).length]).toEqual([1, 0]);
    act(() => useSessionsStore.setState({ pendingLocalTurns: { [id]: "message-2" } }));
    expect(host.textContent).toBe("");
    expect(drawn).toEqual(rows.map((_, index) => index ? 0 : 1));
  });

  it("reads as words in the row, with its meaning for a screen reader", () => {
    const status = sidebarRowStatus({ archiving: false, setupFailed: false, cloudStatus: null, awaiting: null, working: false, unread: false, note: note() });
    act(() => root.render(createElement(SidebarWorkspaceRowMeta, { workspace: { id: "w" }, pulls: [], status, cloud: false, cloudStatus: null, updatedAt: 1 })));
    const word = host.querySelector("[data-sidebar-status-word]")!;
    expect(word.textContent).toBe("Waits for you: Which plan should I take?");
    expect(word.querySelector(".sr-only")?.textContent).toBe("Waits for you: ");
    expect(host.querySelector("[data-sidebar-row-time]")).toBeNull();
  });
});
