// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostAgentRow } from "@zeros/protocol/remote-host-agents";

const there = vi.hoisted(() => ({
  hostAgents: { list: vi.fn(), cancel: vi.fn(), startLink: vi.fn(), linkState: vi.fn() }, hostUpdate: { show: vi.fn() }, hostApprovals: { list: vi.fn() }, hostAutomation: { show: vi.fn() },
  agentLists: { refresh: vi.fn(), subscribe: () => () => {}, view: vi.fn() }, terminals: { signIn: vi.fn() },
  offlineChats: async () => null, elsewhere: async () => null,
}));
const state = vi.hoisted(() => ({ machines: [] as object[], listed: [] as object[], generation: 0, organizations: [{ id: "acme", name: "Acme" }], open: vi.fn(async () => {}) }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => there }));
vi.mock("../../../platform/app", async original => ({ ...await original<object>(), shellOpenUrl: state.open }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<object>(), nativeInvoke: async () => [], nativeListen: async () => () => {} }));
vi.mock("../../team/team-store", async original => ({ ...await original<object>(), getOrganizationStoreGeneration: () => state.generation, getTeamStoreState: () => ({ me: { organizations: state.organizations } }) }));
vi.mock("../../team/control-plane", async original => ({ ...await original<object>(), CONTROL_PLANE_URL: "https://zeros.example.invalid", controlPlane: { listMachines: async () => state.listed } }));
vi.mock("../../remote-hosts/remote-workspaces-sync", () => ({
  activeRemotePairing: () => null, subscribeActiveRemotePairing: () => () => {}, useRemoteMachines: () => state.machines, remoteMachines: () => state.machines, connectMachine: vi.fn(), disconnectMachine: vi.fn(),
}));
vi.mock("../../remote-hosts/computers-gate", () => ({ computersActive: () => true, useComputersActive: () => true }));
vi.mock("../quit-confirm", () => ({ useQuitConfirmPreference: () => ({}) }));
vi.mock("../machine-people-page", () => ({ MachinePeoplePage: () => "People" }));
vi.mock("../inline-login-terminal", () => ({ InlineLoginTerminal: () => createElement("div", { className: "xterm", tabIndex: 0 }, createElement("div", { "data-find-bar": "" }, createElement("input"))) }));

import { MachinesPanel } from "../machines-panel";

const computer = (name: string, more: object = {}) => ({ name, hostId: `host-${name}`, pairing: `pairing-${name}`, connected: true, reconnects: true, organizationId: null, ...more });
const agent = (provider: HostAgentRow["provider"], change: Partial<HostAgentRow> = {}): HostAgentRow => ({
  provider, installed: { version: "2.1.353", supported: true }, runtime: { source: "installed", version: "2.1.353", supported: true },
  signIn: "signed-out", allowed: true, unavailable: ["signed-out"], offered: true, ways: [provider === "claude" ? "terminal" : "link"], ...change,
});
const link = { state: "waiting", expiresAt: 1, link: { provider: "cursor", url: "https://cursor.com/loginDeepControl?uuid=1" } };
const START = "Who may start work hereYour other machines and CloudTheir agents ask you firstAlways ask";
let root: ReturnType<typeof createRoot>;
function Page() {
  const [openMachine, onOpenMachine] = useState<string | null>(null), [area, setArea] = useState<HTMLElement | null>(null);
  return createElement("div", { ref: setArea }, createElement(MachinesPanel, { openMachine, onOpenMachine, drawer: area && { area, mode: "side" } }));
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve)); });
const draw = async () => { act(() => root.render(createElement(Page))); await settle(); };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  state.generation++;
  state.machines = [computer("studio"), computer("tower")];
  state.listed = [];
  there.hostAgents.list.mockImplementation(async () => ({ checkedAt: 1, agents: [agent("claude"), agent("codex", { signIn: "signed-in", unavailable: [] }), agent("cursor")] }));
  there.hostAgents.cancel.mockResolvedValue(undefined);
  there.hostAgents.startLink.mockResolvedValue("sign-in-1");
  there.hostAgents.linkState.mockResolvedValue(link);
  there.hostUpdate.show.mockResolvedValue({ version: "0.1.36", available: "0.1.37", state: "idle" });
  there.hostApprovals.list.mockResolvedValue([]);
  there.hostAutomation.show.mockResolvedValue({ setting: null, kind: "projects", projects: [{ projectId: "web", revision: 1, name: "Web" }], administrator: null, fromServer: true, fromComputers: true });
  there.terminals.signIn.mockReturnValue({ sessionId: "s", cwd: "c" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

const drawer = () => document.querySelector<HTMLElement>("[data-side-drawer]"), title = () => drawer()?.querySelector("h2")?.textContent;
const row = (name: string) => [...document.querySelectorAll("bdi")].find(text => text.textContent === name)!.closest<HTMLElement>("button")!;
const click = async (element: HTMLElement | null | undefined) => { await act(async () => element!.click()); await settle(); };
const named = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const button = (text: string) => [...drawer()!.querySelectorAll("button")].find(each => each.textContent === text);
const escape = async (target: Element) => { await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); }); await settle(); };
/** What a person sees, without what is hidden, such as the sections behind a step. */
function sees() {
  const shown = drawer()!.cloneNode(true) as HTMLElement;
  for (const gone of shown.querySelectorAll("[hidden], [aria-hidden]")) gone.remove();
  return [...shown.querySelectorAll("[data-side-drawer-body]")].map(body => body.textContent).join("|");
}

it("shows the agents and the computer itself, and says in its row what is new there", async () => {
  await draw();
  expect(row("studio").textContent).toBe("studioOnline · 0.1.37 available");
  await click(row("studio"));
  expect(title()).toBe("studio");
  expect(sees().startsWith(START)).toBe(true);
  expect(sees().slice(START.length)).toMatch(/^AgentsClaudeNot signed inSign inCodexSigned inCursorNot signed inSign inMachineNamestudioZerosVersion 0\.1\.36 · 0\.1\.37 availableUpdateForget/);
});

it("signs in as a step of the drawer, and waits while the person is in the browser", async () => {
  await draw();
  await click(row("studio"));
  await click(named("Sign in: Cursor"));
  expect([title(), sees()]).toEqual(["Sign in to Cursor on studio", "Agents on studio use this sign-in.Only continue if you started this sign-in on studio.Waiting for Cursor…CancelOpen browser"]);
  await click(button("Open browser"));
  await act(async () => { window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus")); });
  await settle();
  expect([state.open.mock.calls, title(), there.hostAgents.cancel.mock.calls]).toEqual([[[link.link.url]], "Sign in to Cursor on studio", []]);
});

it.each<[string, () => Promise<void>, string | undefined]>([
  ["its arrow", () => click(named("Back")), "studio"],
  ["Cancel", () => click(button("Cancel")), "studio"],
  ["the drawer's ×", () => click(named("Close")), undefined],
  ["Escape", () => escape(drawer()!.querySelector("h2")!), undefined],
  ["another computer's row", () => click(row("tower")), "tower"],
])("ends the sign-in there once the step is left by %s, and not before", async (_, leave, next) => {
  await draw();
  await click(row("studio"));
  await click(named("Sign in: Cursor"));
  expect(there.hostAgents.cancel).not.toHaveBeenCalled();
  await leave();
  expect([title(), there.hostAgents.cancel.mock.calls]).toEqual([next, [["host-studio", { signInId: "sign-in-1" }]]]);
  // And nothing goes on by itself with the computer it was for.
  await click(row("studio"));
  expect([title(), sees().startsWith(`${START}Agents`), there.hostAgents.startLink.mock.calls.length]).toEqual(["studio", true, 1]);
});

it("leaves Escape to the sign-in's own terminal and to its find bar", async () => {
  await draw();
  await click(row("studio"));
  await click(named("Sign in: Claude"));
  for (const inside of [".xterm", "[data-find-bar] input"]) await escape(drawer()!.querySelector(inside)!);
  expect(title()).toBe("Sign in to Claude on studio");
  await escape(button("Cancel")!);
  expect(drawer()).toBeNull();
});

it("only tells someone who doesn't manage an organization's computer how its agents stand", async () => {
  state.machines = [computer("build-server", { organizationId: "acme" })];
  there.agentLists.view.mockReturnValue({ agents: [agent("claude", { signIn: "signed-in", unavailable: [] }), agent("cursor")] });
  there.hostAutomation.show.mockResolvedValue({ setting: null, kind: "projects", projects: [], administrator: "disabled", fromServer: true, fromComputers: true });
  await draw();
  expect(row("build-server").textContent).toBe("build-serverOnline · Acme");
  await click(row("build-server"));
  expect(drawer()!.querySelector("h2")!.parentElement!.textContent).toContain("Acme");
  expect(sees()).toMatch(/^Who may start work hereOffAn administrator turned this off\.AgentsClaudeSigned inCursorNot signed inAn administrator signs them in\.MachineNamebuild-serverForgetRemoves it from this Mac onlyForget$/);
  // What only a manager may ask that computer.
  expect([there.hostAgents.list.mock.calls, there.hostUpdate.show.mock.calls]).toEqual([[], []]);
});

it("shows an administrator of the computer its people, and everything it says of itself", async () => {
  state.machines = [computer("build-server", { organizationId: "acme" })];
  state.listed = [{ machineId: "m", kind: "organization", organizationId: "acme", name: "build-server", hostId: "host-build-server", lastAnsweredAt: null, administer: true, devices: [] }];
  await draw();
  await click(row("build-server"));
  expect(sees()).toMatch(/^Who may start work here.*Always askPeopleAgentsClaude.*MachineNamebuild-serverZerosVersion 0\.1\.36/);
});

it("keeps what is allowed without asking between the agents and the computer itself", async () => {
  there.hostApprovals.list.mockResolvedValue([{ approvalId: "a", provider: "claude", text: "pnpm test", repository: "web" }]);
  await draw();
  await click(row("studio"));
  expect(sees()).toMatch(/Not signed inSign inAllowed without askingpnpm testClaude · webRemoveMachineName/);
});

it.each([["of their own", null, 2], ["of an organization", "acme", 1]])("offers work from other computers only beside another one %s", async (_, organizationId, switches) => {
  Element.prototype.scrollIntoView = vi.fn();
  state.machines = [computer("studio"), computer("tower", { organizationId })];
  await draw();
  await click(row("studio"));
  await act(async () => { named("Who may start work on studio: Always ask")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await click([...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find(choice => choice.textContent === "Always allow in…"));
  expect(document.querySelectorAll("[role=dialog]:not([data-side-drawer]) [role=switch]")).toHaveLength(switches);
});

it("offers to connect on top while it is offline, with when it was last there", async () => {
  state.machines = [computer("studio", { connected: false, cause: "relay-host-offline", lastSeen: Date.now() - 3 * 3_600_000 })];
  await draw();
  expect(row("studio").textContent).toBe("studioOffline · Last seen 3 hours ago");
  await click(row("studio"));
  expect(sees()).toMatch(/^ConnectionLast seen 3 hours agoConnectAgentsOffline\. Connect to see its agents\.MachineNamestudio/);
});
