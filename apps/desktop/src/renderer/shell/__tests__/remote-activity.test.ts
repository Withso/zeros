// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { cloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { registerChatInView, resetChatUnreadForTests, setChatsInView } from "../../features/agent/chat-unread";
import { RemoteAttention } from "../../features/remote-hosts/remote-attention";
import { startRemoteWorkspaces, type RemoteWorkspacesRuntime } from "../../features/remote-hosts/remote-workspaces-sync";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { type RemoteHostCommands, type RemoteHostsMessage, type RemoteHostView } from "../../platform/bridge/remote-host-bridge";
import { TooltipProvider } from "../../shared/ui/primitives";
import { publishRemoteProject } from "../../state/remote-workspace-catalog";
import type { ShellTab } from "../shell-tabs-model";
import { ShellTabStrip } from "../shell-tab-strip";
import { SidebarWorkspaceRow } from "../sidebar-workspace-row";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WORKSPACE = "22222222-2222-4222-8222-222222222222", CHAT = "44444444-4444-4444-8444-444444444444";
const NONE: string[] = [];
const id = (n: number) => `77777777-7777-4777-8777-${String(n).padStart(12, "0")}`;
const key = remoteWorkspaceKey({ hostId: HOST, workspaceId: WORKSPACE });
const tabs = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../features/remote-hosts/computers-gate", () => ({ computersActive: () => true, useComputersActive: () => true }));
vi.mock("../shell-tabs-store", async original => ({
  ...await original<typeof import("../shell-tabs-store")>(), useShellTabs: () => ({ tabs: tabs.list, activeId: "t1" }),
}));
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

async function open({ tab = true } = {}) {
  // jsdom has neither.
  Element.prototype.getAnimations ??= () => [];
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  tabs.list = tab ? [{ id: "t1", destination: { kind: "workspace", folder: key } } as ShellTab] : [];
  const refused = async () => ({ ok: false, reason: "not-available" });
  const host: RemoteHostView = {
    hostId: HOST, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
    grant: { repositories: { web: ["read"] } }, pairing: "a",
  };
  let apply!: (message: RemoteHostsMessage) => void;
  const stop = startRemoteWorkspaces({
    commands: new Proxy({ list: async () => ({ enabled: true, hosts: [host] }) }, { get: (of, name) => Reflect.get(of, name) ?? refused }) as unknown as RemoteHostCommands,
    pairing: {} as RemoteWorkspacesRuntime["pairing"], report: async () => ({ enabled: true }), active: () => true,
    listen: async handler => { apply = handler; return () => {}; },
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  onTestFinished(() => { act(() => root.unmount()); stop(); document.body.innerHTML = ""; vi.restoreAllMocks(); resetChatUnreadForTests(); });
  let sequence = 0, seq = 0, connected = true;
  const frame = (body: object) => act(async () => apply({ hostId: HOST, stream: id(90), seq: seq++, ...body } as RemoteHostsMessage));
  const order = () => ({ bootId: id(91), sequence: sequence++ });
  const watch = vi.fn(async (_hostIds: string[]) => {});
  const show = (row = true) => act(async () => root.render(createElement(TooltipProvider, { children: [
    createElement(RemoteAttention, { key: "attention", watch }), createElement(ShellTabStrip, { key: "tabs" }),
    row && createElement(SidebarWorkspaceRow, { key: "row", workspace: remoteWorkspaceRow({ hostId: HOST, workspaceId: WORKSPACE }, { title: "boston", branch: "" }),
      machine: { hostId: HOST, pairing: "a", name: "studio", connected }, repositoryLead: true, grouped: false, active: false, project: null, chatIds: NONE, onSelect() {}, onPrefetch() {} }),
  ] })));
  const connection = async (now: boolean) => {
    connected = now;
    await act(async () => apply({ kind: "hosts", enabled: true, hosts: [{ ...host, connected, ...(!connected && { reconnects: true }) }] }));
    await show();
  };
  await act(async () => {});
  publishRemoteProject(key, "web");
  await connection(true);
  await frame({ kind: "sync", mode: "resynced", snapshot: { order: order(), workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false }, requests: [] });
  return {
    watch, show, connection,
    event: (event: object) => frame({ kind: "event", order: order(), event: { workspaceId: WORKSPACE, chatId: CHAT, turnId: id(1), ...event } }),
    /** The person looks at that chat. */
    read: () => act(async () => setChatsInView([remoteScopedId({ hostId: HOST, workspaceId: WORKSPACE }, CHAT)])),
    row: () => document.querySelector("[data-active]:not([role=tab])")!, tab: () => document.querySelector("[role=tab]")!,
  };
}

const mark = (of: Element) => (of.querySelector("[data-sidebar-lead-dot=status], [data-shell-tab-mark], [aria-label=\"Agent working\"], .lucide-server")?.getAttribute("aria-label")) ?? null;

it("shows work on another computer in its row and tab as Local work, and that it is done until somebody looks", async () => {
  const t = await open();
  expect([mark(t.row()), mark(t.tab())]).toEqual([null, "Another computer"]);
  await t.event({ kind: "text", text: "On it" });
  expect([mark(t.row()), mark(t.tab())]).toEqual(["Agent working", "Agent working"]);
  expect(t.row().textContent).toContain("Working");
  // The end arrives while the row is out of view.
  await t.show(false);
  await t.event({ kind: "done", stopReason: "end_turn" });
  await t.show();
  expect([mark(t.row()), mark(t.tab())]).toEqual(["Done", "Done"]);
  expect(t.row().textContent).not.toContain("Working");
  await t.read();
  expect([mark(t.row()), mark(t.tab())]).toEqual([null, "Another computer"]);
  // Watched to its end, or stopped: nothing to tell.
  await t.event({ kind: "text", turnId: id(2), text: "More" });
  await t.event({ kind: "done", turnId: id(2), stopReason: "end_turn" });
  expect([mark(t.row()), mark(t.tab())]).toEqual([null, "Another computer"]);
});

it("shows a failure on both remote marks until the agent resumes, then stays clear on Stop", async () => {
  const t = await open();
  await t.event({ kind: "done", stopReason: "failed" });
  expect([mark(t.row()), mark(t.tab())]).toEqual(["Failed", "Failed"]);
  expect(t.row().textContent).toContain("Failed");
  await t.event({ kind: "text", turnId: id(2), text: "Retry" });
  expect([mark(t.row()), mark(t.tab())]).toEqual(["Agent working", "Agent working"]);
  await t.event({ kind: "done", turnId: id(2), stopReason: "cancelled" });
  expect([mark(t.row()), mark(t.tab())]).toEqual([null, "Another computer"]);
});

it("says what waits for this person, then goes on", async () => {
  const t = await open();
  await t.event({ kind: "text", text: "On it" });
  await t.event({ kind: "permission", requestId: id(5), resolverEpoch: 1, expiresAt: Date.now() + 60_000, title: "Bash: ls" });
  expect([mark(t.row()), mark(t.tab())]).toEqual(["Needs approval", "Needs approval"]);
  expect(t.row().textContent).toContain("Needs approval");
  await t.event({ kind: "done", stopReason: "cancelled" });
  expect([mark(t.row()), mark(t.tab())]).toEqual([null, "Another computer"]);
});

it("never shows work on a computer nobody can reach", async () => {
  const t = await open();
  await t.event({ kind: "text", text: "On it" });
  await t.connection(false);
  expect([mark(t.row()), mark(t.tab())]).toEqual([null, "Another computer"]);
  expect(t.row().textContent).toContain("Offline");
  expect(t.row().textContent).not.toContain("Working");
  await t.connection(true);
  expect(mark(t.row())).toBe("Agent working");
});

it("has a silent computer looked after only while this window shows its work", async () => {
  const t = await open({ tab: false });
  const now = () => t.watch.mock.lastCall![0];
  expect(now()).toEqual([]);
  await t.event({ kind: "text", text: "On it" });
  expect(now()).toEqual([HOST]);
  const asked = t.watch.mock.calls.length;
  await t.event({ kind: "text", text: " still" });
  expect(t.watch).toHaveBeenCalledTimes(asked);
  await t.event({ kind: "done", stopReason: "end_turn" });
  expect(now()).toEqual([]);

  tabs.list = [{ id: "t0", destination: { kind: "workspace", folder: "remote:broken" } }, { id: "t1", destination: { kind: "workspace", folder: key } }] as ShellTab[];
  await t.show();
  expect(now()).toEqual([HOST]);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(now()).toEqual([]);
  visibility.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(now()).toEqual([HOST]);
  // Main may start afresh with a connection, so it hears it again.
  for (const connected of [false, true]) {
    const { length } = t.watch.mock.calls;
    await t.connection(connected);
    expect(t.watch.mock.calls.slice(length)).toEqual([[[HOST], [], false]]);
  }
});

it("goes on looking after a computer that went away while an agent worked there", async () => {
  const t = await open({ tab: false });
  await t.event({ kind: "text", text: "On it" });
  await t.connection(false);
  expect(t.watch.mock.lastCall![0]).toEqual([HOST]);
});

it("sends both visible remote panes once, leaving Personal, organization Local and Cloud alone", async () => {
  const t = await open();
  const target = { hostId: HOST, workspaceId: WORKSPACE };
  const first = remoteScopedId(target, CHAT), side = remoteScopedId(target, id(4));
  await act(async () => setChatsInView([id(10), id(11), cloudScopedId({ organizationId: id(12), workspaceId: WORKSPACE }, id(13)), first]));
  const duplicate = registerChatInView(first), remove = registerChatInView(side);
  expect(t.watch).toHaveBeenLastCalledWith([HOST], [{ ...target, chatId: CHAT }, { ...target, chatId: id(4) }], false);
  duplicate();
  remove();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(t.watch).toHaveBeenLastCalledWith([], [{ ...target, chatId: CHAT }], true);
  visibility.mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(t.watch).toHaveBeenLastCalledWith([HOST], [{ ...target, chatId: CHAT }], false);
  await act(async () => setChatsInView([]));
  await t.event({ kind: "deferred" });
  expect(mark(t.row())).toBe("Agent working");
  await t.event({ kind: "done", stopReason: "end_turn" });
  expect(mark(t.row())).toBe("Done");
});
