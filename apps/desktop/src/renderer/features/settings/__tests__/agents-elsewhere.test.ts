// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAutomation } from "@zeros/protocol/agent-handover";
import type { HostAutomation } from "@zeros/protocol/remote-host-automation";

const hostAutomation = vi.hoisted(() => ({ show: vi.fn(), set: vi.fn() }));
const cloudRequest = vi.hoisted(() => vi.fn());
const page = vi.hoisted(() => ({ cloud: false, generation: 0, said: vi.fn() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => ({ hostAutomation }) }));
vi.mock("../../../platform/cloud-workspaces", () => ({ cloudAccountRequest: cloudRequest }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => page.generation }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label: string; children: ReactElement }) => cloneElement(children, { "data-reason": label }) }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: (text: string) => page.said(text) } }));

import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { AgentsElsewhere, automationLabel, WhoMayStart } from "../agents-elsewhere";

const WEB = { projectId: "web", revision: 2 }, DOCS = { projectId: "docs", revision: 1 };
const there: Record<string, HostAutomation | "none"> = {};
const computer = (change: Partial<HostAutomation> = {}): HostAutomation => ({ setting: null, kind: "projects", projects: [{ ...WEB, name: "Web" }, { ...DOCS, name: "Docs" }], administrator: null, fromServer: true, fromComputers: false, ...change });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.resetAllMocks();
  page.generation++; page.cloud = false;
  for (const id of Object.keys(there)) delete there[id];
  hostAutomation.show.mockImplementation(async (id: string) => structuredClone(there[id] ?? "none"));
  hostAutomation.set.mockImplementation(async (id: string, setting: RemoteAutomation) => { there[id] = { ...there[id] as HostAutomation, setting }; });
});

const settle = () => act(async () => { for (let n = 0; n < 5; n++) await new Promise(resolve => setTimeout(resolve)); });
/** One computer's drawer. `others`: the person has another computer of their own. */
async function show({ id = "studio", connected = true, others = true } = {}) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const draw = async (connected: boolean) => {
    await act(async () => { root.render(createElement(WhoMayStart, { machine: { hostId: id, pairing: id, name: id, connected } as never, others, surfaceActive: true })); });
    await settle();
  };
  await draw(connected);
  return { parent, draw };
}
/** What stands below the list: only Cloud's own row. */
async function below() {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  await act(async () => { root.render(createElement(AgentsElsewhere, { cloud: page.cloud, surfaceActive: true })); });
  await settle();
  return parent;
}
const button = (name: string) => document.querySelector<HTMLElement>(`[aria-label^="Who may start work on ${name}:"]`);
const pressed = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };
const choose = async (name: string, item: string) => {
  await act(async () => { button(name)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await settle();
  await pressed([...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find(row => row.textContent === item)!);
};
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const box = (label: string) => [...dialog()!.querySelectorAll("label")].find(row => row.textContent === label)!.querySelector("input")!;
const inDialog = (label: string) => pressed([...dialog()!.querySelectorAll("button")].find(row => row.textContent === label)!);

it.each<[RemoteAutomation | null, Partial<HostAutomation>, string]>([
  [null, {}, "Always ask"], [{ agents: "ask" }, {}, "Always ask"], [{ agents: "disabled" }, {}, "Off"],
  [{ agents: "always", cloud: false, computers: false, projects: [WEB] }, {}, "Always in Web"],
  [{ agents: "always", cloud: true, computers: false, projects: [WEB, DOCS] }, {}, "Always in 2 projects"],
  [{ agents: "always", cloud: false, computers: false, projects: [{ projectId: "elsewhere", revision: 1 }] }, {}, "Always in 1 project"],
  [{ agents: "always", cloud: false, computers: false, projects: [{ projectId: "a", revision: null }] }, { kind: "repositories" }, "Always in 1 repository"],
  [{ agents: "always", cloud: false, computers: false, projects: [WEB, DOCS] }, { kind: "repositories" }, "Always in 2 repositories"],
])("names the choice %j", (setting, change, words) => { expect(automationLabel(setting, computer(change))).toBe(words); });

it("shows nothing for a machine that doesn't take such work, and keeps its place while that is asked", async () => {
  let answer = (_: HostAutomation | "none") => {};
  hostAutomation.show.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  const { parent } = await show();
  expect([parent.querySelector("[aria-busy=true]")?.getAttribute("aria-label"), parent.textContent]).toEqual(["Who may start work here", "Who may start work here"]);
  await act(async () => answer("none")); await settle();
  expect(parent.textContent).toBe("");
});

it.each<[RemoteAutomation | null, Partial<HostAutomation>, string]>([
  [null, {}, "Their agents ask you firstAlways ask"],
  [{ agents: "disabled" }, {}, "Their agents can’t start work hereOff"],
  [{ agents: "always", cloud: false, computers: false, projects: [WEB] }, {}, "In other projects they ask you firstAlways in Web"],
  [{ agents: "always", cloud: false, computers: false, projects: [WEB, DOCS] }, { kind: "repositories" }, "In other repositories they ask you firstAlways in 2 repositories"],
])("says what the choice %j means", async (setting, change, words) => {
  there.studio = computer({ setting, ...change });
  expect((await show()).parent.textContent).toBe(`Who may start work hereYour other machines and Cloud${words}`);
  expect(button("studio")).not.toBeNull();
});

it("doesn't name Cloud where no work arrives from there", async () => {
  there.studio = computer({ fromServer: false });
  expect((await show()).parent.textContent).toBe("Who may start work hereYour other machinesTheir agents ask you firstAlways ask");
});

it("turns a machine off and back to asking, at once and on that machine", async () => {
  there.studio = computer();
  await show();
  let done = () => {};
  hostAutomation.set.mockImplementationOnce((id: string, setting: RemoteAutomation) => new Promise<void>(resolve => { done = () => { there[id] = computer({ setting }); resolve(); }; }));
  await choose("studio", "Off");
  expect([button("studio")!.textContent, (button("studio") as HTMLButtonElement).disabled]).toEqual(["Off", true]);
  await act(async () => done()); await settle();
  expect([button("studio")!.textContent, (button("studio") as HTMLButtonElement).disabled]).toEqual(["Off", false]);
  await choose("studio", "Always ask");
  expect(hostAutomation.set.mock.calls).toEqual([["studio", { agents: "disabled" }], ["studio", { agents: "ask" }]]);
});

it("saves the projects that were ticked, and Cloud only by its own switch", async () => {
  there.studio = computer();
  await show();
  await choose("studio", "Always allow in…");
  expect(dialog()!.textContent).toContain("Agents on your other machines start work in these projects without asking. In Full access they still ask. The chat that asked goes on by itself when the work is done.");
  expect(dialog()!.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("false");
  await pressed(box("Docs")); await inDialog("Save");
  expect(hostAutomation.set).toHaveBeenLastCalledWith("studio", { agents: "always", cloud: false, computers: false, projects: [DOCS] });
  expect([dialog(), button("studio")!.textContent]).toEqual([null, "Always in Docs"]);
  await choose("studio", "Always allow in…");
  expect([box("Web").checked, box("Docs").checked]).toEqual([false, true]);
  await pressed(dialog()!.querySelector<HTMLElement>("[role=switch]")!); await inDialog("Save");
  expect(hostAutomation.set).toHaveBeenLastCalledWith("studio", { agents: "always", cloud: true, computers: false, projects: [DOCS] });
  await choose("studio", "Always allow in…");
  await pressed(box("Docs")); await inDialog("Save");
  expect(hostAutomation.set).toHaveBeenLastCalledWith("studio", { agents: "ask" });
});

it("offers nothing about Cloud where no such work arrives", async () => {
  there.studio = computer({ fromServer: false, fromComputers: false });
  await show();
  await choose("studio", "Always allow in…");
  expect([dialog()!.querySelector("[role=switch]"), dialog()!.textContent]).toEqual([null, expect.not.stringContaining("Cloud")]);
  await pressed(box("Web")); await inDialog("Save");
  expect(hostAutomation.set).toHaveBeenCalledWith("studio", { agents: "always", cloud: false, computers: false, projects: [WEB] });
});

it("lets the person's other computers in only by their own switch", async () => {
  there.studio = computer({ fromServer: true, fromComputers: true });
  await show();
  await choose("studio", "Always allow in…");
  const switches = [...dialog()!.querySelectorAll<HTMLElement>("[role=switch]")];
  expect(switches.map(item => [dialog()!.querySelector(`label[for="${item.id}"]`)?.textContent, item.getAttribute("aria-checked"), document.getElementById(item.getAttribute("aria-describedby")!)!.textContent])).toEqual([
    ["Also from Cloud", "false", "Zeros’ server passes this on without your app confirming it."],
    ["Also from your other computers", "false", "They start work here without your app confirming it. An organization’s computer always asks."]]);
  await pressed(switches[1]!); await pressed(box("Web")); await inDialog("Save");
  expect(hostAutomation.set).toHaveBeenLastCalledWith("studio", { agents: "always", cloud: false, computers: true, projects: [WEB] });
  await choose("studio", "Always allow in…");
  expect([...dialog()!.querySelectorAll("[role=switch]")].map(item => item.getAttribute("aria-checked"))).toEqual(["false", "true"]);
});

it("offers nothing about other computers while the person has no other one of their own", async () => {
  there.studio = computer({ fromServer: false, fromComputers: true });
  await show({ others: false });
  await choose("studio", "Always allow in…");
  expect(dialog()!.querySelector("[role=switch]")).toBeNull();
  await inDialog("Cancel");
  // Chosen before, so it can be taken back.
  there.studio = computer({ fromServer: false, fromComputers: true, setting: { agents: "always", cloud: false, computers: true, projects: [WEB] } }); page.generation++;
  await show({ others: false });
  await choose("studio", "Always allow in…");
  expect(dialog()!.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("true");
});

it("keeps what another app chose about other computers where this computer offers no such choice", async () => {
  there.studio = computer({ setting: { agents: "always", cloud: false, computers: true, projects: [WEB] } });
  await show();
  await choose("studio", "Always allow in…");
  await pressed(box("Docs")); await inDialog("Save");
  expect(hostAutomation.set).toHaveBeenCalledWith("studio", { agents: "always", cloud: false, computers: true, projects: [WEB, DOCS] });
});

it("changes nothing on Cancel, and keeps what was chosen on a device that sees more", async () => {
  const other = { projectId: "secret", revision: 7 };
  there.studio = computer({ setting: { agents: "always", cloud: false, computers: false, projects: [other] } });
  await show();
  await choose("studio", "Always allow in…");
  expect(dialog()!.textContent).toContain("And 1 more, chosen on another device.");
  await pressed(box("Web")); await inDialog("Cancel");
  expect(hostAutomation.set).not.toHaveBeenCalled();
  await choose("studio", "Always allow in…");
  expect(box("Web").checked).toBe(false);
  await pressed(box("Web")); await inDialog("Save");
  expect(hostAutomation.set).toHaveBeenCalledWith("studio", { agents: "always", cloud: false, computers: false, projects: [other, WEB] });
});

it("says when it couldn't be saved, and takes a change whose answer was lost", async () => {
  there.studio = computer();
  await show();
  hostAutomation.set.mockRejectedValueOnce(new RemoteRefusedError("capability-not-granted"));
  await choose("studio", "Always allow in…");
  await pressed(box("Web")); await inDialog("Save");
  expect([page.said.mock.calls, !!dialog(), button("studio")!.textContent]).toEqual([[["Your access there changed. Choose again."]], true, "Always ask"]);
  await inDialog("Cancel");
  hostAutomation.set.mockImplementationOnce(async (id: string, setting: RemoteAutomation) => { there[id] = computer({ setting }); throw new RemoteRefusedError("outcome-unknown"); });
  await choose("studio", "Off");
  expect([page.said.mock.calls.length, button("studio")!.textContent]).toEqual([1, "Off"]);
});

it("keeps the last known choice of a machine that is offline, without changing it", async () => {
  there.studio = computer({ setting: { agents: "always", cloud: false, computers: false, projects: [WEB] } });
  const { draw } = await show();
  await draw(false);
  expect([button("studio")!.textContent, button("studio")!.getAttribute("aria-disabled"), button("studio")!.dataset.reason]).toEqual(["Always in Web", "true", "Connect to that computer first."]);
  await pressed(button("studio")!);
  expect(document.querySelector("[role=menu]")).toBeNull();
  // Never asked, and nothing is guessed.
  expect((await show({ id: "tower", connected: false })).parent.textContent).toBe("");
});

it("gives an administrator's no no button", async () => {
  there.studio = computer({ administrator: "disabled", setting: { agents: "ask" } });
  const { parent } = await show();
  expect([button("studio"), parent.textContent]).toEqual([null, "Who may start work hereOffAn administrator turned this off."]);
});

it("offers the same for Cloud, by the projects that the person can use there now, and saves it at Zeros", async () => {
  expect((await below()).textContent).toBe(""); expect(cloudRequest).not.toHaveBeenCalled();
  page.cloud = true; page.generation++;
  let chosen = ["o/web"]; const organizations = (owner = "Acme") => [{ name: owner, projects: [["o/web", "Web"], ["o/docs", "Docs"]].map(([projectId, name]) => ({ projectId, name, always: chosen.includes(projectId!) })) }];
  cloudRequest.mockImplementation(async (path: string, _schema: unknown, input?: { body: { projects: string[] } }) => { if (input) { chosen = input.body.projects; return { saved: true }; } return { organizations: organizations() }; });
  const parent = await below(), here = () => document.querySelector<HTMLElement>('[aria-label^="Agents from elsewhere in Cloud:"]');
  expect(parent.textContent).toBe("Agents from elsewhereAgents on one machine can hand work to agents on another. You choose what each one accepts.CloudAlways in Web");
  const open = async (item: string) => { await act(async () => { here()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }); await settle(); await pressed([...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find(row => row.textContent === item)!); };
  expect(here()!.textContent).toBe("Always in Web");
  await open("Always allow in…");
  expect(dialog()!.textContent).toContain("Always allow in Cloud");
  expect(dialog()!.textContent).toContain("Agents on your Macs start work in these projects without asking. In Cloud they have full access to their own machine. After ten new workspaces in an hour they ask again. The chat that asked goes on by itself when the work is done.");
  expect([box("Web").checked, box("Docs").checked, dialog()!.querySelectorAll("[role=switch]").length]).toEqual([true, false, 0]);
  await pressed(box("Docs")); await inDialog("Save");
  expect(cloudRequest).toHaveBeenCalledWith("/v1/cloud-v2/agent-handovers/always", expect.anything(), expect.objectContaining({ method: "PUT", body: { projects: ["o/web", "o/docs"] } }));
  expect([dialog(), here()!.textContent]).toEqual([null, "Always in 2 projects"]);
  await open("Always ask"); expect([chosen, here()!.textContent]).toEqual([[], "Always ask"]);
  // It couldn't be saved: the choice stays open, and says why.
  await open("Always allow in…"); cloudRequest.mockImplementation(async (_path: string, _schema: unknown, input?: object) => { if (input) throw Object.assign(new Error("no"), { code: "project_unavailable" }); return { organizations: organizations() }; });
  await pressed(box("Web")); await inDialog("Save");
  expect([page.said.mock.calls, !!dialog()]).toEqual([[["Your projects in Cloud changed. Choose again."]], true]);
});

it("offers nothing for Cloud without a project there, and on a server that doesn't know the choice", async () => {
  page.cloud = true;
  for (const projects of [[], [{ projectId: "o/web", name: "Web" }]]) {
    page.generation++; cloudRequest.mockResolvedValue({ organizations: [{ name: "Acme", projects }] });
    expect((await below()).textContent).toBe("");
  }
});
