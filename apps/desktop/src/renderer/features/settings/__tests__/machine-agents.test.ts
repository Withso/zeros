// @vitest-environment jsdom
import { act, cloneElement, createElement, Fragment, type ReactElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { HostAgentRow } from "@zeros/protocol/remote-host-agents";

const hostAgents = vi.hoisted(() => ({ install: vi.fn(), cancelInstall: vi.fn(), list: vi.fn(), allow: vi.fn(), cancel: vi.fn(), startLink: vi.fn(), linkState: vi.fn() }));
const page = vi.hoisted(() => ({ signIn: vi.fn(), menus: vi.fn(), generation: 0, said: vi.fn(), open: vi.fn(async () => {}), terminal: null as null | { onExit(): void; onClose(): void } }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => ({ hostAgents, terminals: { signIn: page.signIn }, agentLists: { refresh: page.menus } }) }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => page.generation }));
vi.mock("../../../platform/app", () => ({ shellOpenUrl: page.open }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label: string; children: ReactElement }) => cloneElement(children, { "data-reason": label }) }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: (text: string) => page.said("error", text), success: (text: string) => page.said("success", text) } }));
vi.mock("../inline-login-terminal", () => ({ InlineLoginTerminal: (props: { onExit(): void; onClose(): void }) => { page.terminal = props; return createElement("div", { className: "xterm", tabIndex: 0 }, createElement("textarea", { className: "xterm-helper-textarea" })); } }));

import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { MachineAgents } from "../machine-agents";
import { askedForMachineAgent, askForMachineAgent } from "../settings-navigation";
import { installOutcomeText, machineAgentView, signInOutcomeText } from "../machine-agents-model";

const machine = { hostId: "h", pairing: "p", name: "Studio", connected: true };
const agent = (provider: HostAgentRow["provider"], change: Partial<HostAgentRow> = {}): HostAgentRow => ({
  provider, installed: { version: "2.1.353", supported: true }, runtime: { source: "installed", version: "2.1.353", supported: true },
  signIn: "signed-in", allowed: true, unavailable: [], offered: true, ways: [provider === "codex" ? "link" : "terminal"], ...change,
});
const out: Partial<HostAgentRow> = { signIn: "signed-out", unavailable: ["signed-out"] };
const none: Partial<HostAgentRow> = { installed: null, runtime: null, signIn: "unavailable", unavailable: ["not-installed"], installable: "2.1.353" };
let rows: HostAgentRow[], zeros: string | undefined;
const list = () => ({ checkedAt: 1, agents: structuredClone(rows), ...(zeros && { command: zeros }) });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.resetAllMocks();
  page.generation++;
  page.terminal = null;
  rows = [agent("claude"), agent("codex", out), agent("cursor", { offered: false }), agent("opencode")];
  zeros = "~/.local-zeros-alpha/install/zeros";
  hostAgents.list.mockImplementation(async () => list());
  hostAgents.cancel.mockResolvedValue(undefined);
  page.signIn.mockReturnValue({ sessionId: "s", cwd: "c" });
  page.open.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
});
afterEach(() => { vi.useRealTimers(); });

/** The drawer around the list: a sign-in stands in it as a step of its own, while the list waits behind it. */
function Drawer(props: Omit<Parameters<typeof MachineAgents>[0], "signIn">) {
  const [row, set] = useState<HostAgentRow | null>(null), [place, setPlace] = useState<HTMLElement | null>(null);
  return createElement(Fragment, null,
    createElement("div", { hidden: !!row }, createElement(MachineAgents, { ...props, signIn: { place, row, set } })),
    row && createElement("div", { role: "dialog" }, createElement("h2", { tabIndex: -1 }, `Sign in to ${AGENT_PROVIDERS[row.provider].name} on Studio`), createElement("div", { ref: setPlace }),
      createElement("button", { "aria-label": "Back", onClick: () => set(null) })));
}
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function show(change: object = {}, own = true, surface = { active: true }) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); document.body.innerHTML = ""; });
  const draw = async (next: object) => {
    await act(async () => { root.render(createElement(Drawer, { machine: { ...machine, ...next }, computer: "Studio", own, surfaceActive: surface.active })); });
    await settle();
  };
  await draw(change);
  return { parent, draw };
}
const named = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const click = async (element: HTMLElement | null | undefined) => { if (!element) throw new Error("Nothing to click"); await act(async () => element.click()); await settle(); };
const item = (text: string) => [...document.querySelectorAll<HTMLElement>("[role=menuitem], [role=dialog] button")].find(element => element.textContent === text);
const menu = async (name: string) => { const trigger = named(`More actions for ${name}`)!; await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }); await settle(); };
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");

it("lists the agents Zeros runs there, in Local's order, with what each offers", async () => {
  const { parent } = await show();
  for (const icon of parent.querySelectorAll("[aria-hidden]")) icon.remove();
  expect(parent.textContent).toBe("AgentsClaudeSigned inCodexNot signed inSign inOpenCodeSigned in");
  await menu("Claude");
  expect([...document.querySelectorAll("[role=menuitem]")].map(row => row.textContent)).toEqual(["Sign in again", "Don’t allow here"]);
});

it.each<[string, Partial<HostAgentRow>, object]>([
  ["ready", {}, { line: "Signed in", offers: "menu" }],
  ["signed out", out, { line: "Not signed in", offers: "sign-in" }],
  ["signed out where no sign-in runs", { ...out, ways: [] }, { line: "Sign in on that computer", offers: null, command: "zeros agents login claude" }],
  ["not for Windows yet", { installed: null, runtime: null, signIn: "unavailable", unavailable: ["unsupported-platform"], ways: [] }, { line: "Zeros can’t run Claude on Windows yet", offers: null }],
  ["signing in here", { ...out, signingIn: { by: "this-device", signInId: "x" } }, { line: "Signing in…", offers: "cancel" }],
  ["signing in elsewhere", { ...out, signingIn: { by: "another-device" } }, { line: "Signing in from another device", offers: "sign-in", off: "Another device is signing in. Try again when it’s done." }],
  ["not installed", { installed: null, runtime: null, signIn: "unavailable", unavailable: ["not-installed"] }, { line: "Not installed", offers: null }],
  ["too old", { runtime: { source: "installed", version: "1.0.0", supported: false }, unavailable: ["unsupported-version"] }, { line: "Version 1.0.0 is too old", offers: null }],
  ["in a place others may change", { unavailable: ["untrusted-location"] }, { line: "Other people can change this program", offers: "sign-in", off: "Install it on that computer where only its owner can change it." }],
  ["changed", { unavailable: ["changed"] }, { line: "Other people can change this program", offers: "sign-in", off: "Install it on that computer where only its owner can change it." }],
  ["unchecked", { signIn: "unverified", unavailable: ["unverified"] }, { line: "Couldn’t check this agent", offers: "retry" }],
  ["turned off, whatever else is true", { ...out, allowed: false, unavailable: ["signed-out", "not-allowed"] }, { line: "Not allowed here", offers: "allow" }],
  ["not installed, where Zeros can", { installed: null, runtime: null, signIn: "unavailable", unavailable: ["not-installed"], installable: "2.1.353" }, { line: "Not installed", offers: "sign-in", brings: true }],
  ["being installed, before there is anything to count", { installed: null, runtime: null, unavailable: ["not-installed"], installable: "2.1.353", installing: { percent: null } }, { line: "Installing…", offers: "cancel-install" }],
  ["being installed", { installed: null, runtime: null, unavailable: ["not-installed"], installable: "2.1.353", installing: { percent: 42 } }, { line: "Installing… 42%", offers: "cancel-install" }],
  ["the owner's own and too old", { runtime: { source: "installed", version: "1.0.0", supported: false }, unavailable: ["unsupported-version"], installable: "2.1.353" }, { line: "Version 1.0.0 is too old", offers: "sign-in", brings: true }],
  ["the owner's own and too new", { runtime: { source: "installed", version: "2.10.0", supported: false }, unavailable: ["unsupported-version"], installable: "2.4.4" }, { line: "Version 2.10.0 is too new", offers: "sign-in", brings: true }],
  ["Zeros' own and no longer usable", { runtime: { source: "managed", version: "2.0.0", supported: false }, unavailable: ["unsupported-version"], installable: "2.1.353" }, { line: "Version 2.0.0 is too old", offers: "update" }],
  ["in a place others may change, where Zeros can install its own", { unavailable: ["untrusted-location"], installable: "2.1.353" }, { line: "Other people can change this program", offers: "sign-in", brings: true }],
  ["Zeros' own and changed by somebody", { runtime: { source: "managed", version: "2.1.353", supported: true }, unavailable: ["changed"], installable: "2.1.353" }, { line: "Other people can change this program", offers: "install" }],
  ["there without a program, since the disk was full", { ...none, lastInstall: { outcome: "no-space", at: 1 } }, { line: "Not enough space there", offers: "retry-install" }],
  ["there without a program, since the download failed", { ...none, lastInstall: { outcome: "download-failed", at: 1 } }, { line: "The download failed", offers: "retry-install" }],
  ["there without a program, since it didn't start", { ...none, lastInstall: { outcome: "not-started", at: 1 } }, { line: "It didn’t start there", offers: "retry-install" }],
  ["there, though a later version didn't start", { runtime: { source: "managed", version: "2.1.353", supported: true }, installable: "2.1.357", lastInstall: { outcome: "not-started", at: 1 } }, { line: "Signed in", offers: "menu" }],
  ["Zeros' own with a newer one", { runtime: { source: "managed", version: "2.1.353", supported: true }, installable: "2.1.357", newer: "2.1.357" }, { line: "Signed in", offers: "menu", newer: "2.1.357" }],
  ["being updated", { runtime: { source: "managed", version: "2.1.353", supported: true }, installable: "2.1.357", newer: "2.1.357", installing: { percent: 7 } }, { line: "Updating… 7%", offers: "cancel-install" }],
  ["turned off while it is installed", { allowed: false, installable: "2.1.353", installing: { percent: 7 } }, { line: "Not allowed here", offers: "allow" }],
])("names an agent that is %s", (_, change, expected) => {
  expect(machineAgentView(agent("claude", change), true, "zeros")).toEqual({ off: undefined, ...expected });
});

it("lets nobody sign in from here on an organization's computer", async () => {
  rows = [agent("claude"), agent("codex", out), agent("cursor", out)];
  const { parent } = await show({}, false);
  // As that computer starts it.
  const command = "~/.local-zeros-alpha/install/zeros agents login codex";
  expect(parent.textContent).toContain(`CodexSign in on that computer${command}`);
  expect(named("Sign in: Codex")).toBeNull();
  await click(named("Copy command"));
  expect(vi.mocked(navigator.clipboard.writeText).mock.calls).toEqual([[command]]);
  // No command there signs in to Cursor.
  expect(named("Sign in: Cursor")?.dataset.reason).toBe("Sign in on that computer.");
  await click(named("Sign in: Cursor"));
  expect(dialog()).toBeNull();
});

it("names no command where the computer didn't say how it is started there", async () => {
  zeros = undefined;
  const { parent } = await show({}, false);
  expect(parent.textContent).toContain("CodexSign in on that computer");
  expect([parent.textContent?.includes("agents login"), named("Copy command"), named("Sign in: Codex")]).toEqual([false, null, null]);
});

it("keeps what it last knew while the computer is offline, and changes nothing", async () => {
  const { parent, draw } = await show();
  await draw({ connected: false });
  expect(parent.textContent).toContain("Not signed in");
  expect(named("Sign in: Codex")?.dataset.reason).toBe("Connect to that computer first.");
  await click(named("Sign in: Codex"));
  await menu("Claude");
  await click(item("Don’t allow here"));
  expect([dialog(), hostAgents.allow.mock.calls]).toEqual([null, []]);
});

it.each<[string, object, () => void, string]>([
  ["it is offline and was never read", { connected: false }, () => {}, "AgentsOffline. Connect to see its agents."],
  ["Zeros has paused connections and it was never read", { connected: false, paused: true }, () => {}, "AgentsPaused by Zeros."],
  ["Zeros is older there", {}, () => hostAgents.list.mockResolvedValue("update"), "AgentsUpdate Zeros on that computer to see its agents."],
  ["it is a Mac opened through its own app", {}, () => hostAgents.list.mockResolvedValue("there"), "AgentsManage its agents in Zeros on that Mac."],
])("says so in the empty state when %s", async (_, change, set, words) => {
  set();
  expect((await show(change)).parent.textContent).toBe(words);
});

it("has the computer look again each time the page opens, and takes its word after a change", async () => {
  const surface = { active: true }, { parent, draw } = await show({}, true, surface);
  rows[1] = agent("codex");
  surface.active = false;
  await draw({});
  await settle(2_000);
  surface.active = true;
  await draw({});
  expect(parent.textContent).not.toContain("Not signed in");
  await menu("Claude");
  await click(item("Don’t allow here"));
  expect(hostAgents.list.mock.calls).toEqual([["h", true], ["h", true], ["h", false]]);
});

it("holds the rows' place while loading, and offers to try again once it failed", async () => {
  hostAgents.list.mockReturnValue(new Promise(() => {}));
  expect((await show()).parent.querySelector("[aria-busy=true]")).not.toBeNull();
  page.generation++;
  hostAgents.list.mockRejectedValue(new RemoteRefusedError("host-operation-failed"));
  const { parent } = await show();
  for (let tries = 0; tries < 20 && !parent.textContent!.includes("Retry"); tries++) await settle(1_000);
  expect(parent.textContent).toContain("Couldn’t load this computer’s agents.");
  hostAgents.list.mockImplementation(async () => list());
  await click([...parent.querySelectorAll("button")].find(button => button.textContent === "Retry"));
  expect(parent.textContent).toContain("Signed in");
});

it("never shows an earlier pairing's list, or another account's", async () => {
  const { parent, draw } = await show();
  hostAgents.list.mockReturnValue(new Promise(() => {}));
  await draw({ pairing: "again" });
  expect(parent.textContent).not.toContain("Claude");
  page.generation++;
  await draw({});
  expect(parent.textContent).not.toContain("Claude");
});

it("turns an agent off and on without a question, and tells the agent menus", async () => {
  hostAgents.allow.mockImplementation(async (_host, _provider, allowed) => { rows[0]!.allowed = allowed; });
  const { parent } = await show();
  await menu("Claude");
  await click(item("Don’t allow here"));
  expect(parent.textContent).toContain("ClaudeNot allowed here");
  await menu("Claude");
  expect(item("Sign in again")).toBeUndefined();
  await click(item("Allow here"));
  expect(hostAgents.allow.mock.calls).toEqual([["h", "claude", false], ["h", "claude", true]]);
  expect(page.menus).toHaveBeenCalledWith("h");
  expect(page.said).not.toHaveBeenCalled();
});

it.each([[true, []], [false, [["error", "That didn’t work. Try again."]]]])("after a lost answer, asks what became of it: it happened, %s", async (happened, said) => {
  hostAgents.allow.mockImplementation(async (_host, _provider, allowed) => { if (happened) rows[0]!.allowed = allowed; throw new RemoteRefusedError("uncertain"); });
  await show();
  await menu("Claude");
  await click(item("Don’t allow here"));
  expect(page.said.mock.calls).toEqual(said);
});

it("follows another device's sign-in until it is done", async () => {
  rows[1] = agent("codex", { ...out, signingIn: { by: "another-device" } });
  const { parent } = await show();
  expect(named("Sign in: Codex")?.dataset.reason).toContain("Another device is signing in.");
  rows[1] = agent("codex");
  await settle(3_000);
  expect(parent.textContent).toContain("CodexSigned in");
  const { length } = hostAgents.list.mock.calls;
  await settle(9_000);
  expect(hostAgents.list.mock.calls.length).toBe(length);
});

it("signs in with a code, and says who it is for", async () => {
  let state: object = { state: "starting", expiresAt: 1 };
  hostAgents.startLink.mockResolvedValue("sign-in-1");
  hostAgents.linkState.mockImplementation(async () => state);
  const { parent } = await show();
  await click(named("Sign in: Codex"));
  expect(dialog()?.textContent).toContain("Sign in to Codex on StudioAgents on Studio use this sign-in.");
  expect(dialog()?.textContent).toContain("Only continue if you started this sign-in on Studio.");
  expect(dialog()?.querySelector("[aria-busy=true]")).not.toBeNull();
  state = { state: "waiting", expiresAt: 1, link: { provider: "codex", url: "https://auth.openai.com/codex/device", code: "ABCD-1234" } };
  await settle(1_000);
  expect(dialog()?.textContent).toContain("ABCD-1234");
  await click(item("Copy code and open ChatGPT"));
  expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith("ABCD-1234");
  expect(page.open).toHaveBeenCalledExactlyOnceWith("https://auth.openai.com/codex/device");
  hostAgents.linkState.mockRejectedValueOnce(new RemoteRefusedError("not-connected"));
  await settle(1_000);
  expect(dialog()?.textContent).toContain("ABCD-1234");
  state = { state: "ended", outcome: "signed-in" };
  rows[1] = agent("codex");
  await settle(1_000);
  expect(dialog()).toBeNull();
  expect(page.said.mock.calls).toEqual([["success", "Signed in to Codex on Studio."]]);
  expect(parent.textContent).toContain("CodexSigned in");
  expect(hostAgents.cancel).not.toHaveBeenCalled();
});

it("signs in to Cursor with a link, which has no code", async () => {
  const url = `https://cursor.com/loginDeepControl?challenge=${"c".repeat(43)}&uuid=11111111-2222-4333-8444-555555555555&mode=login&redirectTarget=sdk`;
  let state: object = { state: "starting", expiresAt: 1 };
  rows[2] = agent("cursor", { ...out, ways: ["link"] });
  hostAgents.startLink.mockResolvedValue("sign-in-1");
  hostAgents.linkState.mockImplementation(async () => state);
  await show();
  await click(named("Sign in: Cursor"));
  expect(hostAgents.startLink).toHaveBeenCalledExactlyOnceWith("h", "cursor");
  expect(item("Open browser")).toHaveProperty("disabled", true);
  state = { state: "waiting", expiresAt: 1, link: { provider: "cursor", url } };
  await settle(1_000);
  expect(dialog()?.querySelector("[aria-busy=true]")).toBeNull();
  expect(dialog()?.textContent).toBe("Sign in to Cursor on StudioAgents on Studio use this sign-in."
    + "Only continue if you started this sign-in on Studio.Waiting for Cursor…CancelOpen browser");
  await click(item("Open browser"));
  expect(page.open).toHaveBeenCalledExactlyOnceWith(url);
  // It waits here while the person is in the browser.
  await settle(5_000);
  expect([!!dialog(), hostAgents.cancel.mock.calls]).toEqual([true, []]);
  expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  page.open.mockRejectedValueOnce(new Error("no browser"));
  await click(item("Open browser"));
  expect(page.said.mock.calls).toEqual([["error", "Could not open Cursor"]]);
});

it("ends the sign-in there when it is cancelled, also before it had an id", async () => {
  hostAgents.linkState.mockResolvedValue({ state: "starting", expiresAt: 1 });
  let started!: (id: string) => void;
  hostAgents.startLink.mockReturnValueOnce(new Promise(resolve => { started = resolve; }));
  await show();
  await click(named("Sign in: Codex"));
  await click(item("Cancel"));
  await act(async () => started("late"));
  expect(hostAgents.cancel).toHaveBeenLastCalledWith("h", { signInId: "late" });
  hostAgents.startLink.mockResolvedValue("sign-in-2");
  await click(named("Sign in: Codex"));
  await click(item("Cancel"));
  expect(hostAgents.cancel).toHaveBeenLastCalledWith("h", { signInId: "sign-in-2" });
  expect(page.said).not.toHaveBeenCalled();
});

it("says why a sign-in couldn't start", async () => {
  hostAgents.startLink.mockRejectedValue(new RemoteRefusedError("sign-in-busy"));
  await show();
  await click(named("Sign in: Codex"));
  expect([dialog(), page.said.mock.calls]).toEqual([null, [["error", "Another device is signing in. Try again when it’s done."]]]);
});

it("signs in through a terminal, and takes the computer's word for how it ended", async () => {
  rows[0] = agent("claude", { ...out, lastSignIn: { outcome: "signed-out", at: 5 } });
  await show();
  await click(named("Sign in: Claude"));
  expect(page.signIn).toHaveBeenCalledExactlyOnceWith("h", "claude", expect.any(Function));
  rows[0] = agent("claude", { ...out, signingIn: { by: "this-device-terminal", terminalId: "t" }, lastSignIn: { outcome: "signed-out", at: 5 } });
  await act(async () => page.terminal!.onExit());
  await settle(1_000);
  expect([dialog(), page.said.mock.calls]).toEqual([null, []]);
  rows[0] = agent("claude", { ...out, lastSignIn: { outcome: "keychain-locked", at: 6 } });
  await settle(3_000);
  expect(page.said.mock.calls).toEqual([["error", signInOutcomeText("keychain-locked", "claude", "Studio")]]);
  expect(page.said.mock.calls[0]![1]).toContain("Studio's login Keychain is locked");
});

it("keeps Escape from the drawer where the sign-in's own terminal or its find bar takes it", async () => {
  rows[0] = agent("claude", out);
  await show();
  await click(named("Sign in: Claude"));
  const press = async (element: Element) => { const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }); await act(async () => { element.dispatchEvent(event); }); return event.defaultPrevented; };
  const terminal = document.querySelector(".xterm")!;
  expect(await press(terminal)).toBe(true);
  const bar = terminal.appendChild(document.createElement("div"));
  bar.dataset.findBar = "";
  terminal.classList.remove("xterm");
  expect(await press(bar)).toBe(true);
  expect(await press(item("Cancel")!)).toBe(false);
});

it("takes the focus to the step and back to that agent, and asks the computer again once it is left", async () => {
  hostAgents.startLink.mockResolvedValue("sign-in-1");
  hostAgents.linkState.mockResolvedValue({ state: "starting", expiresAt: 1 });
  await show();
  const focused = () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent;
  await click(named("Sign in: Codex"));
  expect(focused()).toBe("Sign in to Codex on Studio");
  const before = hostAgents.list.mock.calls.length;
  await click(named("Back"));
  expect([focused(), hostAgents.cancel.mock.calls, hostAgents.list.mock.calls.length]).toEqual(["Sign in: Codex", [["h", { signInId: "sign-in-1" }]], before + 1]);
  // From a menu, whose button is hidden by then. What is typed next belongs to the terminal.
  await menu("Claude");
  await click(item("Sign in again"));
  await settle(1_000);
  expect(document.activeElement?.className).toBe("xterm-helper-textarea");
  rows[1] = agent("codex");
  await click(named("Back"));
  expect(focused()).toBe("More actions for Claude");
  await menu("Codex");
  await click(item("Sign in again"));
  await settle(1_000);
  expect(focused()).toBe("Sign in to Codex on Studio");
});

it("cancels a sign-in this device left running", async () => {
  rows[0] = agent("claude", { ...out, signingIn: { by: "this-device-terminal", terminalId: "t" } });
  hostAgents.cancel.mockImplementation(async () => { rows[0] = agent("claude", out); });
  const { parent } = await show();
  await click(named("Cancel: Claude"));
  expect(hostAgents.cancel).toHaveBeenCalledExactlyOnceWith("h", { terminalId: "t" });
  expect(parent.textContent).toContain("ClaudeNot signed in");
});

it("keeps another agent's sign-in open when the last one's outcome arrives", async () => {
  rows[0] = agent("claude", out);
  hostAgents.startLink.mockResolvedValue("sign-in-2");
  hostAgents.linkState.mockResolvedValue({ state: "waiting", expiresAt: 1, link: { provider: "codex", url: "https://auth.openai.com/codex/device", code: "ABCD-1234" } });
  await show();
  await click(named("Sign in: Claude"));
  rows[0] = agent("claude", { ...out, signingIn: { by: "this-device-terminal", terminalId: "t" } });
  await act(async () => page.terminal!.onExit());
  await settle();
  await click(named("Sign in: Codex"));
  await settle(1_000);
  rows[0] = agent("claude", { lastSignIn: { outcome: "signed-in", at: 6 } });
  await settle(3_000);
  expect(page.said.mock.calls).toEqual([["success", "Signed in to Claude on Studio."]]);
  expect(dialog()?.textContent).toContain("ABCD-1234");
  expect(hostAgents.cancel).not.toHaveBeenCalled();
});

it("ends a sign-in when the page is left, and starts none by itself on the way back", async () => {
  hostAgents.startLink.mockResolvedValue("sign-in-1");
  hostAgents.linkState.mockResolvedValue({ state: "starting", expiresAt: 1 });
  const surface = { active: true }, { draw } = await show({}, true, surface);
  await click(named("Sign in: Codex"));
  surface.active = false;
  await draw({});
  expect(hostAgents.cancel).toHaveBeenCalledExactlyOnceWith("h", { signInId: "sign-in-1" });
  surface.active = true;
  await draw({});
  expect([dialog(), hostAgents.startLink.mock.calls.length]).toEqual([null, 1]);
});

const missing = { ...none, ways: [] };

it("signs in where no program is yet: it is installed first, and shows how far it is", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockImplementation(async () => { rows[0] = agent("claude", { ...missing, installing: { percent: null } }); });
  const { parent } = await show();
  await click(named("Install: Claude"));
  expect(hostAgents.install).toHaveBeenCalledExactlyOnceWith("h", "claude");
  expect(parent.textContent).toContain("Installing…Cancel");
  expect(dialog()).toBeNull();
  rows[0]!.installing = { percent: 42 };
  await settle(1_000);
  expect(parent.textContent).toContain("Installing… 42%");
  rows[0] = agent("claude", { ...out, installable: "2.1.353", lastInstall: { outcome: "installed", at: 9 } });
  await settle(1_000);
  expect(parent.textContent).toContain("ClaudeNot signed in");
  expect(page.signIn).toHaveBeenCalledExactlyOnceWith("h", "claude", expect.any(Function));
  expect(dialog()?.textContent).toContain("Sign in to Claude on Studio");
  expect(page.said).not.toHaveBeenCalled();
  const { length } = hostAgents.list.mock.calls;
  await settle(9_000);
  expect(hostAgents.list.mock.calls.length).toBe(length);
});

it("says that it is there when somebody is signed in already", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockImplementation(async () => { rows[0] = agent("claude", { installable: "2.1.353", lastInstall: { outcome: "installed", at: 9 } }); });
  await show();
  await click(named("Install: Claude"));
  expect([dialog(), page.said.mock.calls]).toEqual([null, [["success", "Installed Claude on Studio."]]]);
});

it("says how it ended where nobody can sign in from here", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockImplementation(async () => { rows[0] = agent("claude", { ...out, ways: [], installable: "2.1.353", lastInstall: { outcome: "installed", at: 9 } }); });
  await show();
  await click(named("Install: Claude"));
  expect([dialog(), page.said.mock.calls]).toEqual([null, [["success", "Installed Claude on Studio."]]]);
});

it("shows the row of the agent that a chat led to, once", async () => {
  const shown: (string | null | undefined)[] = [], surface = { active: false };
  Element.prototype.scrollIntoView = function () { shown.push(this.querySelector("button")?.getAttribute("aria-label")); };
  askForMachineAgent({ hostId: "another", provider: "codex" });
  const { draw } = await show({}, true, surface), focused = () => document.activeElement?.getAttribute("aria-label");
  surface.active = true;
  await draw({});
  expect([shown, askedForMachineAgent()?.hostId]).toEqual([[], "another"]);
  surface.active = false;
  await draw({});
  await act(async () => askForMachineAgent({ hostId: "h", provider: "codex" }));
  // The page isn't open yet.
  expect(shown).toEqual([]);
  surface.active = true;
  await draw({});
  expect([shown, focused(), askedForMachineAgent()]).toEqual([["Sign in: Codex"], "Sign in: Codex", null]);
  // It's already open.
  await act(async () => askForMachineAgent({ hostId: "h", provider: "opencode" }));
  expect(focused()).toBe("More actions for OpenCode");
  await settle(9_000);
  expect(shown).toHaveLength(2);
  // One that this computer doesn't offer.
  await act(async () => askForMachineAgent({ hostId: "h", provider: "cursor" }));
  expect([shown.length, askedForMachineAgent()]).toEqual([2, null]);
});

it("opens no sign-in once the page was left while its program came", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockImplementation(async () => { rows[0]!.installing = { percent: 1 }; });
  const surface = { active: true }, { draw } = await show({}, true, surface);
  await click(named("Install: Claude"));
  surface.active = false;
  await draw({});
  rows[0] = agent("claude", { ...out, installable: "2.1.353", lastInstall: { outcome: "installed", at: 9 } });
  await settle(2_000);
  surface.active = true;
  await draw({});
  expect([dialog(), page.said.mock.calls]).toEqual([null, [["success", "Installed Claude on Studio."]]]);
});

it("says why it isn't there, and tries again with the sign-in after it", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockImplementationOnce(async () => { rows[0] = agent("claude", { ...missing, lastInstall: { outcome: "no-space", at: 9 } }); });
  const { parent } = await show();
  await click(named("Install: Claude"));
  expect([dialog(), page.said.mock.calls]).toEqual([null, [["error", "Not enough space on Studio."]]]);
  expect(parent.textContent).toContain("ClaudeNot enough space thereRetry");
  hostAgents.install.mockImplementationOnce(async () => { rows[0] = agent("claude", { ...out, installable: "2.1.353", lastInstall: { outcome: "installed", at: 10 } }); });
  await click(named("Retry: Claude"));
  expect(dialog()?.textContent).toContain("Sign in to Claude on Studio");
});

it("only installs on an organization's computer, where nobody signs in from here", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockImplementation(async () => { rows[0] = agent("claude", { ...out, installable: "2.1.353", lastInstall: { outcome: "installed", at: 9 } }); });
  const { parent } = await show({}, false);
  await click(named("Install: Claude"));
  expect([dialog(), page.said.mock.calls]).toEqual([null, [["success", "Installed Claude on Studio."]]]);
  expect(parent.textContent).toContain("Sign in on that computer~/.local-zeros-alpha/install/zeros agents login claude");
});

it("says how the second of two installations ended, though a list from before its press arrived in between", async () => {
  rows = [agent("claude", { ...missing, installing: { percent: 10 } }), agent("codex", missing)];
  let answer!: () => void;
  hostAgents.install.mockImplementation(() => new Promise<void>(resolve => { answer = () => { rows[1]!.installing = { percent: 0 }; resolve(); }; }));
  await show();
  await click(named("Install: Codex"));
  await settle(1_000);
  answer();
  await settle(1_000);
  rows[1] = agent("codex", { installable: "2.1.353", lastInstall: { outcome: "installed", at: 9 } });
  await settle(1_000);
  expect(page.said.mock.calls).toEqual([["success", "Installed Codex on Studio."]]);
});

it("takes nothing another device installs later for its own, once its press was refused", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockRejectedValue(new RemoteRefusedError("host-operation-failed"));
  await show();
  await click(named("Install: Claude"));
  expect(page.said).toHaveBeenCalledOnce();
  rows[0] = agent("claude", { ...missing, installing: { percent: 50 } });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await settle(30_000);
  rows[0] = agent("claude", { ...out, lastInstall: { outcome: "installed", at: 9 } });
  await settle(5_000);
  expect(page.said).toHaveBeenCalledOnce();
});

it("says nothing about one that was cancelled, or that another device or the computer itself started", async () => {
  rows[0] = agent("claude", missing);
  hostAgents.install.mockImplementation(async () => { rows[0]!.installing = { percent: 1 }; });
  hostAgents.cancelInstall.mockImplementation(async () => { delete rows[0]!.installing; });
  const { parent } = await show();
  await click(named("Install: Claude"));
  await click(named("Cancel: Claude"));
  expect(hostAgents.cancelInstall).toHaveBeenCalledExactlyOnceWith("h", "claude");
  expect(parent.textContent).toContain("ClaudeNot installedInstall");
  rows[0]!.installing = { percent: 50 };
  await settle(30_000);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  rows[0] = agent("claude", { lastInstall: { outcome: "installed", at: 9 } });
  await settle(5_000);
  expect(page.said).not.toHaveBeenCalled();
});

it("updates Zeros' own copy from the menu, and names the version that stays when the new one didn't start", async () => {
  const own: Partial<HostAgentRow> = { runtime: { source: "managed", version: "2.1.353", supported: true }, installable: "2.1.357", newer: "2.1.357" };
  rows[0] = agent("claude", own);
  hostAgents.install.mockImplementation(async () => { rows[0] = agent("claude", { ...own, lastInstall: { outcome: "not-started", at: 9 } }); throw new RemoteRefusedError("uncertain"); });
  await show();
  await menu("Claude");
  expect([...document.querySelectorAll("[role=menuitem]")].map(row => row.textContent)).toEqual(["Update to 2.1.357", "Sign in again", "Don’t allow here"]);
  await click(item("Update to 2.1.357"));
  expect(page.said.mock.calls).toEqual([["error", "The new version didn’t start. Studio still uses 2.1.353."]]);
});

it.each([["installed", "Installed Claude on Studio."], ["updated", "Updated Claude on Studio."], ["no-space", "Not enough space on Studio."], ["download-failed", "Couldn’t download Claude. Check Studio’s connection."],
  ["not-started", "Couldn’t install Claude on Studio."], ["failed", "Couldn’t install Claude on Studio."]] as const)("says how an installation ended: %s", (outcome, words) => {
  expect(installOutcomeText(outcome, "Claude", "Studio", null)).toBe(words);
});

it("lets nobody install while the computer is offline", async () => {
  rows[0] = agent("claude", missing);
  const { draw } = await show();
  await draw({ connected: false });
  expect(named("Install: Claude")?.dataset.reason).toBe("Connect to that computer first.");
  await click(named("Install: Claude"));
  expect(hostAgents.install).not.toHaveBeenCalled();
});
