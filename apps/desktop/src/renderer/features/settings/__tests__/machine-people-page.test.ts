// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteMachine, RemoteMachineDetail } from "@zeros/protocol/remote-machines";

const api = vi.hoisted(() => ({ machine: vi.fn(), listMembers: vi.fn(), setMachinePerson: vi.fn(), setMachineRules: vi.fn(), removeMachinePerson: vi.fn(), listMachines: vi.fn() }));
vi.mock("../../team/control-plane", async original => ({ ...await original<object>(), CONTROL_PLANE_URL: "https://zeros.example", controlPlane: api }));
vi.mock("../../../platform/team-sharing-state", () => ({ useMyUserId: () => "me" }));
let generation = 0;
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => generation }));

const said = vi.hoisted(() => vi.fn());
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label: string; children: ReactElement }) => cloneElement(children, { "data-reason": label }) }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: said } }));

const hostSpaces = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => ({ hostSpaces }) }));

import { ControlPlaneError } from "../../team/control-plane";
import { MachinePeoplePage } from "../machine-people-page";

const MACHINE = { machineId: "m", organizationId: "org", hostId: "h", name: "Shared", administer: true, kind: "organization" } as RemoteMachine;
type Capabilities = RemoteMachineDetail["people"][number]["projects"][number]["capabilities"];
const project = (projectId: string, capabilities: Capabilities = ["read", "edit"]) => ({ projectId, capabilities, otherWorkspaces: true, workspaceLimit: null });
const person = (accountId: string, name: string, change = {}) => ({ accountId, name, trusted: false, fullTerminal: false, devices: 1, projects: [project("web")], ...change });
const CHANGED = "Who can use this computer changed. Check it, then try again.";
let detail: RemoteMachineDetail;

beforeEach(() => {
  generation++;
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  detail = {
    machine: MACHINE, settings: { trustedPeople: false, offlineHistory: "prohibited", maxAgeMs: 86_400_000 },
    people: [person("me", "Arun Kumar", { trusted: true, fullTerminal: true }), person("priya", "Priya Nair", { projects: [project("web"), project("api")] })],
    organization: {
      members: [["me", "Arun Kumar"], ["priya", "Priya Nair"], ["alex1", "Alex"], ["alex2", "Alex"], ["sam", "Sam Lee"]].map(([accountId, name]) => ({ accountId, name })),
      projects: [{ projectId: "web", name: "Zeros" }, { projectId: "api", name: "0colors" }],
    },
  } as unknown as RemoteMachineDetail;
  api.machine.mockImplementation(async () => structuredClone(detail));
  api.listMembers.mockResolvedValue({ members: ["me", "priya", "alex1", "alex2", "sam"].map(id => ({ id, email: `${id}@example.invalid`, role: id === "me" ? "owner" : "member" })) });
});

async function open(props = {}) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); document.body.innerHTML = ""; });
  await act(async () => { root.render(createElement(MachinePeoplePage, { machine: MACHINE, ...props })); });
  return parent;
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const byText = (text: string, selector = "button, [role=menuitem], [role=menuitemradio], [role=option], label") =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(element => element.textContent === text);
const press = async (element: HTMLElement | null | undefined, key = "Enter") => {
  if (!element) throw new Error("Nothing to press");
  await act(async () => { element.focus(); element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  await settle();
};
const click = async (element: HTMLElement | null | undefined) => { if (!element) throw new Error("Nothing to click"); await act(async () => element.click()); await settle(); };
/** What a choice is called, without the line that says what it does. */
const called = (row: HTMLElement) => row.querySelector("[role=menuitemradio] > span > span")?.textContent ?? row.textContent;
const menu = async (label: string, choice: string) => { await press(document.querySelector<HTMLElement>(`[aria-label^="${label}"]`)); await click([...document.querySelectorAll<HTMLElement>("[role=menuitem], [role=menuitemradio]")].find(row => called(row) === choice)); };

it("names each person with their projects, and gives an owner with everything no choice", async () => {
  const page = await open();
  expect(page.textContent).toMatch(/Arun Kumar \(you\)OwnerFull(?! access)/);
  expect(page.textContent).toContain("Priya NairZeros, 0colorsLimited");
  expect(page.textContent).not.toContain("@example.invalid");
  detail.people[0]!.fullTerminal = false;
  generation++;
  expect((await open()).textContent).toContain("Arun Kumar (you)OwnerTrusted");
});

it("names the sections as the drawer does, and keeps what a level reaches and where a full terminal needs its yes", async () => {
  detail.settings.agentsFromElsewhere = detail.settings.automaticUpdates = true;
  const { textContent } = await open();
  expect(textContent).toMatch(/^Who can use it.*Add personTrusted and Full can reach everything this computer’s account can\. A full terminal also needs a yes on the computer itself: zeros host grants full-terminal\.Rules/);
  expect(textContent).toMatch(/RulesWorks offline forThen it stops and checks access24 hoursSave chatsOn members’ devicesStart work hereMembers’ other machines and CloudUpdate automaticallyAt night, when nothing runs$/);
});

it("tells two people with one name apart by email", async () => {
  detail.people.push(person("alex1", "Alex"), person("alex2", "alex"));
  const { textContent } = await open();
  expect(textContent).toContain("alex1@example.invalid · Zeros");
  expect(textContent).toContain("alex2@example.invalid · Zeros");
});

it("holds the page's place while loading, then says what went wrong or that access ended", async () => {
  api.machine.mockReturnValue(new Promise(() => {}));
  expect((await open()).querySelector("[aria-busy=true]")).not.toBeNull();
  generation++;
  api.machine.mockRejectedValue(new ControlPlaneError(403, "forbidden", "Requires admin role"));
  const refused = await open();
  expect(refused.textContent).toContain("Your account no longer has access to this computer. Ask its administrator.");
  expect(refused.querySelectorAll("button")).toHaveLength(0);
});

it("trusts someone in one step, from exactly what the page showed", async () => {
  await open();
  await menu("Access for Priya Nair", "Trusted");
  const expected = { trusted: false, fullTerminal: false, projects: [project("web"), project("api")] };
  const allowed: Capabilities = ["read", "edit", "run-agent", "terminal"];
  expect(api.setMachinePerson).toHaveBeenCalledExactlyOnceWith("m", "priya", { trusted: true, fullTerminal: false, projects: [project("web", allowed), project("api", allowed)], expected, allowTrust: true });
  expect(api.machine).toHaveBeenCalledTimes(2);
});

it("doesn't turn trust back on where the page showed it allowed", async () => {
  detail.settings.trustedPeople = true;
  await open();
  await menu("Access for Priya Nair", "Full");
  expect(api.setMachinePerson.mock.calls[0]![2]).not.toHaveProperty("allowTrust");
});

it("shows what another administrator made of it when a change comes too late", async () => {
  const page = await open();
  api.setMachinePerson.mockImplementation(async () => {
    detail.people[1]!.projects = [project("api")] as never;
    throw new ControlPlaneError(409, "machine_changed", "changed");
  });
  await menu("Access for Priya Nair", "Trusted");
  expect(said).toHaveBeenLastCalledWith(CHANGED);
  expect(page.querySelector("[role=alert]")).toBeNull();
  expect(page.textContent).toContain("Priya Nair0colorsLimited");
});

it("changes a rule from the value shown, and keeps the switch where Zeros has it", async () => {
  const page = await open();
  expect(page.textContent).toContain("24 hours");
  api.setMachineRules.mockRejectedValueOnce(new ControlPlaneError(409, "machine_changed", "changed"));
  await click(page.querySelector<HTMLElement>("[role=switch]"));
  expect(api.setMachineRules).toHaveBeenCalledWith("m", { offlineHistory: "allowed", expected: { offlineHistory: "prohibited" } });
  expect(page.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("false");
  expect(said).toHaveBeenLastCalledWith(CHANGED);
  expect(page.querySelector("[role=alert]")).toBeNull();
  await press([...page.querySelectorAll<HTMLElement>("button")].find(button => button.textContent === "24 hours"));
  await click(byText("3 days"));
  expect(api.setMachineRules).toHaveBeenLastCalledWith("m", { maxAgeMs: 259_200_000, expected: { maxAgeMs: 86_400_000 } });
});

it("lets an administrator turn updates by themselves off, where Zeros knows that rule", async () => {
  const label = () => byText("Update automatically", "label") as HTMLLabelElement | undefined;
  await open();
  expect(label()).toBeUndefined();
  document.body.innerHTML = "";
  generation++;
  detail.settings.automaticUpdates = true;
  api.setMachineRules.mockImplementation(async () => { detail.settings.automaticUpdates = false; });
  const page = await open(), rule = () => document.getElementById(label()!.htmlFor)!;
  expect(page.textContent).toContain("At night, when nothing runs");
  await click(rule());
  expect(api.setMachineRules).toHaveBeenCalledWith("m", { automaticUpdates: false, expected: { automaticUpdates: true } });
  expect(rule().getAttribute("aria-checked")).toBe("false");
});

it("lets an administrator turn work from agents elsewhere off, where Zeros knows that rule", async () => {
  const label = () => byText("Start work here", "label") as HTMLLabelElement | undefined;
  await open();
  expect(label()).toBeUndefined();
  document.body.innerHTML = "";
  generation++;
  detail.settings.agentsFromElsewhere = true;
  api.setMachineRules.mockImplementation(async () => { detail.settings.agentsFromElsewhere = false; });
  const page = await open(), rule = () => document.getElementById(label()!.htmlFor)!;
  expect(page.textContent).toContain("Members’ other machines and Cloud");
  await click(rule());
  expect(api.setMachineRules).toHaveBeenCalledWith("m", { agentsFromElsewhere: false, expected: { agentsFromElsewhere: true } });
  expect(rule().getAttribute("aria-checked")).toBe("false");
});

it("adds someone with at least one project, as Limited, and keeps the choices when refused", async () => {
  await open();
  await click(byText("Add person"));
  const add = () => byText("Add") as HTMLButtonElement;
  expect(add().disabled).toBe(true);
  await press(document.querySelector<HTMLElement>("[role=combobox]"));
  expect([...document.querySelectorAll("[role=option]")].map(option => option.textContent)).toEqual(["Alexalex1@example.invalid", "Alexalex2@example.invalid", "Sam Leesam@example.invalid"]);
  await press(document.querySelectorAll<HTMLElement>("[role=option]")[2]);
  expect(add().disabled).toBe(true);
  await click(document.querySelector<HTMLElement>("[role=dialog] input[type=checkbox]"));
  api.setMachinePerson.mockRejectedValueOnce(new ControlPlaneError(409, "machine_changed", "changed"));
  await click(add());
  const dialog = document.querySelector("[role=dialog]")!;
  expect(said).toHaveBeenLastCalledWith(CHANGED);
  expect(dialog.querySelector("[role=alert]")).toBeNull();
  expect(dialog.textContent).toContain("Sam Lee");
  expect(dialog.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
  await click(add());
  expect(api.setMachinePerson).toHaveBeenLastCalledWith("m", "sam", { trusted: false, fullTerminal: false, expected: null,
    projects: [{ projectId: "web", capabilities: ["read", "edit", "create-workspace", "commit-local", "push-publish"], otherWorkspaces: true, workspaceLimit: null }] });
  await vi.waitFor(async () => { await settle(); expect(document.querySelector("[role=dialog]")).toBeNull(); });
});

it("says why nobody can be added", async () => {
  const add = () => byText("Add person")!;
  const reason = () => add().getAttribute("data-reason");
  detail.organization!.members = detail.organization!.members.slice(0, 2);
  await open();
  expect(add().getAttribute("aria-disabled")).toBe("true");
  expect(reason()).toBe("Everyone in this organization is already here.");
  await click(add());
  expect(document.querySelector("[role=dialog]")).toBeNull();
  document.body.innerHTML = "";
  detail.organization!.projects = [];
  generation++;
  await open();
  expect(reason()).toBe("This organization has no projects yet.");
});

it("lets nobody choose between two who look the same while their emails are unknown", async () => {
  api.listMembers.mockRejectedValue(new TypeError("fetch failed"));
  await open();
  await click(byText("Add person"));
  await press(document.querySelector<HTMLElement>("[role=combobox]"));
  expect([...document.querySelectorAll("[role=option]")].map(option => option.hasAttribute("data-disabled"))).toEqual([true, true, false]);
});

it("changes someone's projects from exactly what the page showed", async () => {
  await open();
  await menu("Access for Priya Nair", "Projects…");
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>("[role=dialog] input[type=checkbox]")];
  expect(boxes().map(box => box.checked)).toEqual([true, true]);
  await click(boxes()[1]);
  await click(byText("Save", "[role=dialog] button"));
  expect(api.setMachinePerson).toHaveBeenCalledExactlyOnceWith("m", "priya", { trusted: false, fullTerminal: false, projects: [project("web")],
    expected: { trusted: false, fullTerminal: false, projects: [project("web"), project("api")] } });
});

it("asks before removing someone, and says why it can't", async () => {
  await open();
  await menu("Access for Priya Nair", "Remove");
  expect(document.querySelector("[role=dialog]")!.textContent).toContain("They lose access to this computer now. Their workspaces stay, for you to give to someone else.");
  expect(api.removeMachinePerson).not.toHaveBeenCalled();
  api.removeMachinePerson.mockRejectedValueOnce(new ControlPlaneError(409, "machine_last_administrator", "Add another first."));
  await click(byText("Remove", "[role=dialog] button"));
  expect(said).toHaveBeenLastCalledWith("Add another first.");
  await click(byText("Remove", "[role=dialog] button"));
  expect(api.removeMachinePerson).toHaveBeenLastCalledWith("m", "priya");
  await vi.waitFor(async () => { await settle(); expect(document.querySelector("[role=dialog]")).toBeNull(); });
});

const paired = (connected = true) => ({ paired: { hostId: "h", pairing: "p", connected } });
const levels = () => [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")];
const openLevels = async (parent: HTMLElement, name = "Priya Nair") => { await press(parent.querySelector<HTMLElement>(`[aria-label^="Access for ${name}"]`)); return levels().find(row => called(row) === "Isolated")!; };

it("makes someone isolated where the computer is ready for it, with a terminal and nothing more", async () => {
  hostSpaces.mockResolvedValue("ready");
  const parent = await open(paired());
  await settle();
  const choice = await openLevels(parent);
  expect(levels().map(row => row.textContent)).toEqual(["LimitedFiles and Git", "IsolatedPlus a closed-off terminal", "TrustedPlus agents and a limited terminal", "FullAny command there"]);
  expect([choice.getAttribute("aria-disabled"), choice.dataset.reason]).toEqual([null, undefined]);
  await press(choice);
  expect(api.setMachinePerson).toHaveBeenCalledExactlyOnceWith("m", "priya", expect.objectContaining({ trusted: false, fullTerminal: false,
    projects: [project("web", ["read", "edit", "terminal"]), project("api", ["read", "edit", "terminal"])] }));
  expect(api.setMachinePerson.mock.calls[0]![2]).not.toHaveProperty("allowTrust");
});

const TERMINAL = "This computer isn’t ready for Isolated. Run zeros host doctor on it to see what’s missing.";
it.each([
  ["it isn't connected", paired(false), "ready", "Connect to this computer first."],
  ["it isn't paired with this device", {}, "ready", "Connect to this computer first."],
  ["it is from before there were spaces", paired(), null, "Update Zeros on this computer first."],
  ["it doesn't run Linux", paired(), "not-linux", "Isolated needs a Linux computer."],
  ["something is missing there", paired(), "apparmor", TERMINAL],
  ["it says a word this app doesn't know", paired(), "moon-phase", TERMINAL],
] as const)("keeps the choice off while %s, and says why", async (_, props, says, reason) => {
  hostSpaces.mockResolvedValue(says);
  const parent = await open(props);
  await settle();
  const choice = await openLevels(parent);
  expect([choice.getAttribute("aria-disabled"), choice.dataset.reason]).toEqual(["true", reason]);
  await press(choice);
  await act(async () => { choice.click(); });
  expect(api.setMachinePerson).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("moon-phase");
});

it("names someone isolated also while the computer is away, and lets that be taken back", async () => {
  detail.people[1]!.projects = [project("web", ["read", "edit", "terminal"]), project("api")] as never;
  const parent = await open(paired(false));
  expect(parent.textContent).toContain("Isolated in some projects");
  await openLevels(parent);
  await press(levels()[0]);
  expect(api.setMachinePerson).toHaveBeenCalledWith("m", "priya", expect.objectContaining({ trusted: false, projects: [project("web"), project("api")] }));
});
