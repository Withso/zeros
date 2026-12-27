// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { TooltipProvider } from "../../shared/ui/primitives";
import { SidebarWorkspaceRow, type SidebarWorkspaceRowProps } from "../sidebar-workspace-row";
import { resetWorkspaceChangeLinesForTests } from "../use-workspace-change-lines";

const git = vi.hoisted(() => ({ gitChangeLineCounts: vi.fn(async () => ({ additions: 3, deletions: 1 })) }));
const openInNewTab = vi.hoisted(() => vi.fn());
const names = vi.hoisted(() => ({ may: null as string | null, rename: vi.fn(async (_key: string, _title: string) => {}), status: vi.fn(async (_key: string, _status: string) => {}), toast: vi.fn(), archive: vi.fn() }));
vi.mock("../../state/use-remote-change", async original => ({
  ...await original<typeof import("../../state/use-remote-change")>(), useRemoteChange: (destination: string) => destination.startsWith("remote:") ? names.may : null,
}));
vi.mock("../../platform/bridge/remote-host-bridge", async original => ({
  ...await original<typeof import("../../platform/bridge/remote-host-bridge")>(), activeRemoteHostBridge: () => ({ renameWorkspace: names.rename, setWorkspaceStatus: names.status, activity: () => null }),
}));
vi.mock("../../shared/ui/primitives/elements", async original => {
  const real = await original<typeof import("../../shared/ui/primitives/elements")>();
  return { ...real, toast: Object.assign(() => {}, real.toast, { error: names.toast }) };
});
vi.mock("../../platform/git", async original => ({ ...await original<typeof import("../../platform/git")>(), ...git }));
vi.mock("../../platform/runtime", async original => ({ ...await original<typeof import("../../platform/runtime")>(), useNativeRuntime: () => ({ ready: true }) }));
vi.mock("../shell-tabs-store", async original => ({ ...await original<typeof import("../shell-tabs-store")>(), openWorkspaceInNewShellTab: openInNewTab }));
vi.mock("../sidebar-workspace-hover-card", () => ({ SidebarWorkspaceHoverCard: ({ machine, project, repositoryName, changeLines }: SidebarWorkspaceRowProps & { changeLines: { additions: number; deletions: number } }) =>
    createElement("div", { "data-card": [machine?.name, project?.name, repositoryName, changeLines.additions, changeLines.deletions].join() }) }));
vi.mock("../../features/remote-hosts/remote-share-dialog", () => ({
  RemoteShareDialog: ({ workspaceKey, name, machine }: Record<string, string>) => createElement("div", { "data-share": `${workspaceKey} ${name} ${machine}` }),
}));
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const target = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" }, key = remoteWorkspaceKey(target);
const machine = { hostId: target.hostId, pairing: "a", name: "studio", connected: true };
const there = { ...remoteWorkspaceRow(target, { title: "boston", branch: "" }), lastActiveAt: null };
const here = { ...there, id: "w1", path: "/repo/w1", placement: undefined, lastActiveAt: 1 };
const NONE: string[] = [];

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  names.may = null;
  vi.useFakeTimers();
  // jsdom has neither.
  Element.prototype.getAnimations ??= () => [];
  Element.prototype.checkVisibility ??= () => true;
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); vi.clearAllMocks(); });

const show = (props: Partial<SidebarWorkspaceRowProps> = {}) => {
  const onSelect = vi.fn();
  act(() => root.render(createElement(TooltipProvider, { children: createElement(SidebarWorkspaceRow, {
    workspace: there, machine, repositoryLead: true, grouped: true, active: false, project: null, chatIds: NONE, onSelect, onPrefetch() {}, onArchive: names.archive, ...props,
  }) })));
  return onSelect;
};
const row = () => document.querySelector<HTMLElement>("[data-workspace-id]")!;
const button = () => row().querySelector("button")!;
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const hover = async () => {
  act(() => { row().dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
  await wait(1_000);
};
const menu = async () => {
  act(() => { row().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
  await wait(0);
  return [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
};

it("shows a computer's workspace in the shared row, with its name, its computer and nothing it can't do yet", async () => {
  const onSelect = show({ project: { id: "p1", name: "web" } as never, repositoryName: "web" });
  expect(row().textContent).toContain("bostonstudio");
  expect(button().getAttribute("aria-label")).toBe("Open workspace boston, studio");
  await wait(1_000);
  expect(git.gitChangeLineCounts).not.toHaveBeenCalled();
  await hover();
  // No Archive, which a computer with an older Zeros doesn't have, and which isn't everybody's. Its computer is asked for the changed lines once its details are open.
  expect(row().querySelectorAll("button")).toHaveLength(1);
  expect(button().getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector("[data-card]")?.getAttribute("data-card")).toBe("studio,web,web,3,1");
  expect(git.gitChangeLineCounts.mock.calls).toEqual([[key]]);
  expect((await menu()).map(item => item.textContent)).toEqual(["Copy link"]);
  act(() => button().click());
  act(() => { button().dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })); });
  expect(onSelect).toHaveBeenCalledTimes(2);
  expect(openInNewTab).not.toHaveBeenCalled();
});

it("asks a computer that is away for nothing, and opens its details all the same", async () => {
  resetWorkspaceChangeLinesForTests();
  show({ machine: { ...machine, connected: false } });
  await hover();
  expect(document.querySelector("[data-card]")?.getAttribute("data-card")).toBe("studio,,,0,0");
  expect(git.gitChangeLineCounts).not.toHaveBeenCalled();
});

it("takes one line in Compact: another computer's mark, and the time or that it is away", async () => {
  const time = () => row().querySelector("[data-sidebar-row-time]")?.textContent;
  show({ compact: true, workspace: { ...there, lastActiveAt: Date.now() - 3 * 3_600_000 } });
  expect([row().textContent, row().querySelector(".lucide-server")?.getAttribute("aria-label"), button().getAttribute("aria-label")]).toEqual(["boston3h", "Another computer", "Open workspace boston, studio"]);
  show({ compact: true, machine: { ...machine, connected: false } });
  expect(time()).toBe("Offline");
  show({ compact: true, machine: { ...machine, connected: false, paused: true } });
  expect(time()).toBe("Paused by Zeros");
});

it("keeps all of it for a workspace of this computer", async () => {
  show({ workspace: here, machine: undefined, onArchive() {} });
  await hover();
  expect(button().getAttribute("aria-label")).toContain("Open workspace boston, 3 lines added");
  expect(row().querySelector('[aria-label="Archive workspace boston"]')).toBeTruthy();
  expect(document.querySelector("[data-card]")).toBeTruthy();
  expect((await menu()).map(item => item.textContent)).toEqual(["Open in new tab", "Rename…", "Set status", "Continue on new branch", "Pin", "Move to section", "Archive"]);
});

it("offers Share… to the one who may, once its computer can answer", async () => {
  show({ mayShare: true, machine: { ...machine, connected: false } });
  const [link, greyed, ...more] = await menu();
  expect([link?.textContent, greyed?.textContent, greyed?.getAttribute("aria-disabled"), more]).toEqual(["Copy link", "Share…", "true", []]);
  act(() => greyed!.click());
  await wait(10);
  expect(document.querySelector("[data-share]")).toBeNull();
  show({ mayShare: true });
  await wait(0);
  const share = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "Share…")!;
  expect(share.getAttribute("aria-disabled")).not.toBe("true");
  act(() => share.click());
  await wait(10);
  expect(document.querySelector("[data-share]")?.getAttribute("data-share")).toBe(`${key} boston studio`);
});

it("takes a new name for a computer's workspace in the row, from whoever may, and says why it isn't there", async () => {
  names.may = "not-connected";
  show({ machine: { ...machine, connected: false } });
  const [greyed, ...more] = await menu();
  expect([greyed?.textContent, greyed?.getAttribute("aria-disabled")]).toEqual(["Rename…", "true"]);
  expect(more.map(item => [item.textContent, item.getAttribute("aria-disabled")])).toEqual([["Set status", "true"], ["Copy link", null], ["Archive", "true"]]);
  act(() => greyed!.click());
  await wait(10);
  expect(row().querySelector("input")).toBeNull();

  names.may = "yes";
  show();
  await wait(0);
  const type = async (title: string) => {
    if (!document.querySelector("[role=menuitem]")) await menu();
    act(() => document.querySelector<HTMLElement>("[role=menuitem]")!.click());
    await wait(10);
    const field = row().querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, title); field.dispatchEvent(new Event("input", { bubbles: true })); });
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await wait(0);
  };
  await type("Login");
  expect(names.rename).toHaveBeenCalledExactlyOnceWith(key, "Login");
  expect(row().querySelector("input")).toBeNull();
  names.rename.mockRejectedValueOnce(new RemoteRefusedError("capability-not-granted"));
  await type("Sign-in");
  expect(names.toast).toHaveBeenCalledExactlyOnceWith("Couldn't rename workspace", { description: "You may not change names there now." });
});

it("archives a computer's workspace from its row and its menu, where that computer can and this person may", async () => {
  const own = () => row().querySelector<HTMLElement>('[aria-label="Archive workspace boston"]'), item = async () => (await menu()).find(entry => entry.textContent === "Archive");
  names.may = "not-connected";
  show({ machine: { ...machine, connected: false } });
  await hover();
  expect(own()).toBeNull();
  const greyed = await item();
  expect(greyed?.getAttribute("aria-disabled")).toBe("true");
  act(() => greyed!.click());
  await wait(10);
  expect(names.archive).not.toHaveBeenCalled();

  names.may = "yes";
  const onSelect = show();
  await wait(0);
  act(() => own()!.click());
  expect([names.archive.mock.calls, onSelect.mock.calls]).toEqual([[[there]], []]);
  act(() => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(entry => entry.textContent === "Archive")!.click());
  await wait(10);
  expect(names.archive).toHaveBeenCalledTimes(2);
});

it("says nothing of when, for a computer that doesn't say", () => {
  show();
  expect(row().querySelector("[data-sidebar-row-time]")?.textContent).toBe("");
});

it("sets the status of a computer's workspace on that computer, and says why when it doesn't take it", async () => {
  names.may = "yes";
  const choose = async (status: string) => {
    show({ workspace: { ...there, status: "in-progress" } });
    const item = (await menu()).find(entry => entry.textContent === "Set status")!;
    act(() => { item.focus(); item.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
    await wait(300);
    const choices = [...document.querySelectorAll<HTMLElement>("[role=menu]")].at(-1)!.querySelectorAll<HTMLElement>("[role=menuitem]");
    act(() => [...choices].find(entry => entry.textContent === status)!.click());
    await wait(300);
  };
  await choose("In review");
  expect(names.status).toHaveBeenCalledExactlyOnceWith(key, "in-review");
  // The one it has already asks nobody.
  await choose("In progress");
  expect(names.status).toHaveBeenCalledOnce();
  names.status.mockRejectedValueOnce(new RemoteRefusedError("capability-not-granted"));
  await choose("Done");
  expect(names.toast).toHaveBeenLastCalledWith("You may not change the status there now.");
});
