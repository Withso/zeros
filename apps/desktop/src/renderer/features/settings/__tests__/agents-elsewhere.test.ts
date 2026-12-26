// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAutomation } from "@zeros/protocol/agent-handover";
import type { HostAutomation } from "@zeros/protocol/remote-host-automation";

const hostAutomation = vi.hoisted(() => ({ show: vi.fn(), set: vi.fn() }));
const cloudRequest = vi.hoisted(() => vi.fn());
const page = vi.hoisted(() => ({ cloud: false, generation: 0, said: vi.fn(), organizationOf: vi.fn((_id: string): string | null | undefined => null) }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => ({ hostAutomation }) }));
vi.mock("../../../platform/cloud-workspaces", () => ({ cloudAccountRequest: cloudRequest }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => page.generation }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label: string; children: ReactElement }) => cloneElement(children, { "data-reason": label }) }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: (text: string) => page.said(text) } }));

import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { AgentsElsewhere, automationLabel } from "../agents-elsewhere";

const WEB = { projectId: "web", revision: 2 }, DOCS = { projectId: "docs", revision: 1 };
const there: Record<string, HostAutomation | "none"> = {};
const computer = (change: Partial<HostAutomation> = {}): HostAutomation => ({ setting: null, kind: "projects", projects: [{ ...WEB, name: "Web" }, { ...DOCS, name: "Docs" }], administrator: null, fromServer: true, fromComputers: false, ...change });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.resetAllMocks();
  page.organizationOf.mockReturnValue(null);
  page.generation++; page.cloud = false;
  for (const id of Object.keys(there)) delete there[id];
  hostAutomation.show.mockImplementation(async (id: string) => structuredClone(there[id] ?? "none"));
  hostAutomation.set.mockImplementation(async (id: string, setting: RemoteAutomation) => { there[id] = { ...there[id] as HostAutomation, setting }; });
});

const settle = () => act(async () => { for (let n = 0; n < 5; n++) await new Promise(resolve => setTimeout(resolve)); });
async function show(...offline: string[]) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const draw = async (...offline: string[]) => {
    const machines = ["studio", "tower"].map(id => ({ hostId: id, pairing: id, name: id, connected: !offline.includes(id), organizationId: page.organizationOf(id) }));
    await act(async () => { root.render(createElement(AgentsElsewhere, { machines: machines as never, cloud: page.cloud, surfaceActive: true })); });
    await settle();
  };
  await draw(...offline);
  return { parent, draw };
}
const button = (name: string) => document.querySelector<HTMLElement>(`[aria-label^="Agents from elsewhere on ${name}:"]`);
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
  [null, {}, "Ask each time"], [{ agents: "ask" }, {}, "Ask each time"], [{ agents: "disabled" }, {}, "Off"],
  [{ agents: "always", cloud: false, computers: false, projects: [WEB] }, {}, "Always in Web"],
  [{ agents: "always", cloud: true, computers: false, projects: [WEB, DOCS] }, {}, "Always in 2 projects"],
  [{ agents: "always", cloud: false, computers: false, projects: [{ projectId: "elsewhere", revision: 1 }] }, {}, "Always in 1 project"],
  [{ agents: "always", cloud: false, computers: false, projects: [{ projectId: "a", revision: null }] }, { kind: "repositories" }, "Always in 1 repository"],
  [{ agents: "always", cloud: false, computers: false, projects: [WEB, DOCS] }, { kind: "repositories" }, "Always in 2 repositories"],
])("names the choice %j", (setting, change, words) => { expect(automationLabel(setting, computer(change))).toBe(words); });

it("shows nothing while no machine takes such work, and then only the ones that do", async () => {
  expect(((await show()).parent.firstElementChild as HTMLElement).hidden).toBe(true);
  there.studio = computer(); page.generation++;
  const { parent } = await show();
  expect((parent.firstElementChild as HTMLElement).hidden).toBe(false);
  expect([!!button("studio"), !!button("tower")]).toEqual([true, false]);
  expect(parent.textContent).toContain("You choose what each one accepts.");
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
  await choose("studio", "Ask each time");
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

it.each([["belongs to an organization", "org"], ["isn't known to be the person's own", undefined]] as const)("offers nothing about other computers while the only other one %s", async (_, organization) => {
  page.organizationOf.mockImplementation(id => id === "tower" ? organization : null);
  there.studio = computer({ fromServer: false, fromComputers: true });
  await show();
  await choose("studio", "Always allow in…");
  expect(dialog()!.querySelector("[role=switch]")).toBeNull();
  await inDialog("Cancel");
  // Chosen before, so it can be taken back.
  there.studio = computer({ fromServer: false, fromComputers: true, setting: { agents: "always", cloud: false, computers: true, projects: [WEB] } }); page.generation++;
  await show();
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
  expect([page.said.mock.calls, !!dialog(), button("studio")!.textContent]).toEqual([[["Your access there changed. Choose again."]], true, "Ask each time"]);
  await inDialog("Cancel");
  hostAutomation.set.mockImplementationOnce(async (id: string, setting: RemoteAutomation) => { there[id] = computer({ setting }); throw new RemoteRefusedError("outcome-unknown"); });
  await choose("studio", "Off");
  expect([page.said.mock.calls.length, button("studio")!.textContent]).toEqual([1, "Off"]);
});

it("keeps the last known choice of a machine that is offline, without changing it, and gives an administrator's no no button", async () => {
  there.studio = computer({ setting: { agents: "always", cloud: false, computers: false, projects: [WEB] } });
  there.tower = computer({ administrator: "disabled", setting: { agents: "ask" } });
  const { parent, draw } = await show();
  expect([button("tower"), parent.textContent]).toEqual([null, expect.stringContaining("Turned off by its administrator")]);
  await draw("studio");
  expect([button("studio")!.textContent, button("studio")!.getAttribute("aria-disabled"), button("studio")!.dataset.reason]).toEqual(["Always in Web", "true", "Connect to that computer first."]);
  await pressed(button("studio")!);
  expect([document.querySelector("[role=menu]"), parent.textContent]).toEqual([null, expect.stringContaining("Offline")]);
});

it("offers the same for Cloud, by the projects that the person can use there now, and saves it at Zeros", async () => {
  await show(); expect(cloudRequest).not.toHaveBeenCalled();
  page.cloud = true; page.generation++;
  let chosen = ["o/web"]; const organizations = (owner = "Acme") => [{ name: owner, projects: [["o/web", "Web"], ["o/docs", "Docs"]].map(([projectId, name]) => ({ projectId, name, always: chosen.includes(projectId!) })) }];
  cloudRequest.mockImplementation(async (path: string, _schema: unknown, input?: { body: { projects: string[] } }) => { if (input) { chosen = input.body.projects; return { saved: true }; } return { organizations: organizations() }; });
  const { parent } = await show(), here = () => document.querySelector<HTMLElement>('[aria-label^="Agents from elsewhere in Cloud:"]');
  expect((parent.firstElementChild as HTMLElement).hidden).toBe(false);
  const open = async (item: string) => { await act(async () => { here()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }); await settle(); await pressed([...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find(row => row.textContent === item)!); };
  expect(here()!.textContent).toBe("Always in Web");
  await open("Always allow in…");
  expect(dialog()!.textContent).toContain("Always allow in Cloud");
  expect(dialog()!.textContent).toContain("Agents on your Macs start work in these projects without asking. In Cloud they have full access to their own machine. After ten new workspaces in an hour they ask again. The chat that asked goes on by itself when the work is done.");
  expect([box("Web").checked, box("Docs").checked, dialog()!.querySelectorAll("[role=switch]").length]).toEqual([true, false, 0]);
  await pressed(box("Docs")); await inDialog("Save");
  expect(cloudRequest).toHaveBeenCalledWith("/v1/cloud-v2/agent-handovers/always", expect.anything(), expect.objectContaining({ method: "PUT", body: { projects: ["o/web", "o/docs"] } }));
  expect([dialog(), here()!.textContent]).toEqual([null, "Always in 2 projects"]);
  await open("Ask each time"); expect([chosen, here()!.textContent]).toEqual([[], "Ask each time"]);
  // It couldn't be saved: the choice stays open, and says why.
  await open("Always allow in…"); cloudRequest.mockImplementation(async (_path: string, _schema: unknown, input?: object) => { if (input) throw Object.assign(new Error("no"), { code: "project_unavailable" }); return { organizations: organizations() }; });
  await pressed(box("Web")); await inDialog("Save");
  expect([page.said.mock.calls, !!dialog()]).toEqual([[["Your projects in Cloud changed. Choose again."]], true]);
});

it("offers nothing for Cloud without a project there, and on a server that doesn't know the choice", async () => {
  page.cloud = true;
  for (const projects of [[], [{ projectId: "o/web", name: "Web" }]]) {
    page.generation++; cloudRequest.mockResolvedValue({ organizations: [{ name: "Acme", projects }] });
    expect(((await show()).parent.firstElementChild as HTMLElement).hidden).toBe(true);
  }
});
