// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { toast } from "../../../shared/ui/primitives/elements";
import { ControlPlaneError } from "../../team/control-plane";
import { PairedMachines } from "../paired-machines";

const zeros = vi.hoisted(() => ({ request: vi.fn(), generation: 0 }));
vi.mock("../../team/team-store", async original => ({ ...await original<object>(), getOrganizationStoreGeneration: () => zeros.generation }));
vi.mock("../../team/control-plane", async original => ({ ...await original<object>(), CONTROL_PLANE_URL: "https://zeros.example.invalid" }));
vi.mock("../../../platform/cloud-workspaces", () => ({ cloudAccountRequest: zeros.request }));

const machine = (machineId: string, name: string, platform: string, more: object) => ({ machineId, name, platform, shell: platform === "win32" ? "powershell" : "posix",
  hardwareHash: null, current: false, sessionExpiresAt: null, createdAt: "2026-12-01T10:00:00.000Z", lastSeenAt: null, ...more });
const box = machine("51111111-1111-4111-8111-111111111111", "build-box", "linux", { online: true, lastSeenAt: new Date(Date.now() - 7_200_000).toISOString() });
const tower = machine("52111111-1111-4111-8111-111111111111", "Tower", "win32", { online: false, lastSeenAt: new Date(Date.now() - 60_000).toISOString() });
let root: ReturnType<typeof createRoot>, machines: object[];
const labelled = (label: string) => document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!;
const named = (role: string, label: string) => [...document.querySelectorAll<HTMLElement>(role)].find(node => node.textContent === label)!;
const show = (surfaceActive = true) => act(async () => root.render(createElement(TooltipProvider, { children: createElement(PairedMachines, { surfaceActive }) })));
const remove = async () => {
  await act(async () => { labelled("More actions for build-box").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await act(async () => named('[role="menuitem"]', "Remove").click());
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  zeros.generation++;
  machines = [box, tower];
  zeros.request.mockReset().mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }, input?: object) => input ? null : schema.parse({ machines }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("lists the person's paired computers and removes one after the question", async () => {
  await show();
  expect(document.body.textContent).toBe("Used by Cloud chatsbuild-boxLinux · OnlineTowerWindows · Last seen 1 minute ago");
  await remove();
  expect(document.querySelector('[role="dialog"]')!.textContent).toBe("Remove build-box?Cloud chats can no longer run commands on it. You can add it again later.CancelRemove");
  await act(async () => named('[role="dialog"] button', "Remove").click());
  expect(zeros.request.mock.calls.at(-1)).toMatchObject([`/v1/cloud-v2/machines/${box.machineId}`, {}, { method: "DELETE" }]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).toBe("Used by Cloud chatsTowerWindows · Last seen 1 minute ago");
});

it("counts on since a computer was last seen", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  machines = [{ ...tower, lastSeenAt: new Date(Date.now() - 119_000).toISOString() }];
  await show();
  expect(document.body.textContent).toContain("Last seen 1 minute ago");
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(document.body.textContent).toContain("Last seen 2 minutes ago");
});

it("keeps the row and says so when removing fails, and takes one that is gone already as removed", async () => {
  const error = vi.spyOn(toast, "error").mockReturnValue("");
  await show();
  const list = zeros.request.getMockImplementation()!;
  let failure: Error = new Error("offline");
  zeros.request.mockImplementation(async (path, schema, input) => { if (input) throw failure; return list(path, schema, input); });
  await remove();
  await act(async () => named('[role="dialog"] button', "Remove").click());
  expect(error).toHaveBeenCalledExactlyOnceWith("Couldn’t remove this machine.");
  expect(document.body.textContent).toContain("build-boxLinux");
  failure = new ControlPlaneError(404, "not_found", "");
  await act(async () => named('[role="dialog"] button', "Remove").click());
  expect(document.body.textContent).not.toContain("build-box");
  expect(error).toHaveBeenCalledOnce();
});

it("ends Always allow only once the computer confirmed it, and not while it is offline", async () => {
  machines = [{ ...box, alwaysAllowed: true }, { ...tower, alwaysAllowed: true }];
  await show();
  expect(document.body.textContent).toBe("Used by Cloud chatsbuild-boxLinux · Online · Always allowedTowerWindows · Last seen 1 minute ago · Always allowed");
  const open = (name: string) => act(async () => { labelled(`More actions for ${name}`).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await open("Tower");
  expect(named('[role="menuitem"]', "Ask each time").getAttribute("aria-disabled")).toBe("true");
  await act(async () => { named('[role="menuitem"]', "Ask each time").click(); });
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(zeros.request.mock.calls.filter(([, , input]) => input)).toEqual([]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await open("build-box");
    await act(async () => named('[role="menuitem"]', "Ask each time").click());
    expect(zeros.request.mock.calls.filter(([, , input]) => input)).toMatchObject([[`/v1/cloud-v2/machines/${box.machineId}/ask-each-time`, {}, { body: {} }]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(document.body.textContent).toContain("Linux · Online · Always allowed");
    machines = [{ ...box, alwaysAllowed: false }, tower];
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(document.body.textContent).not.toContain("Always allowed");
    const reads = zeros.request.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(zeros.request.mock.calls.length).toBe(reads);
  } finally { vi.useRealTimers(); }
});

it("shows nothing without one, without pairing, before an answer, or for another account", async () => {
  await show(false);
  expect(zeros.request).not.toHaveBeenCalled();
  await show();
  expect(document.body.textContent).toContain("build-box");
  zeros.generation++;
  zeros.request.mockRejectedValue(new ControlPlaneError(404, "not_found", ""));
  await show();
  expect(document.body.textContent).toBe("");
});
