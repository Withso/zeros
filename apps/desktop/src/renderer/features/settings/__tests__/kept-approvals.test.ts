// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { HostApproval } from "@zeros/protocol/remote-host-approvals";

const hostApprovals = vi.hoisted(() => ({ list: vi.fn(), remove: vi.fn() }));
const page = vi.hoisted(() => ({ generation: 0, said: vi.fn() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => ({ hostApprovals }) }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => page.generation }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label: string; children: ReactElement }) => cloneElement(children, { "data-reason": label }) }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: (text: string) => page.said(text) } }));

import { KeptApprovals } from "../kept-approvals";

const there: Record<string, HostApproval[]> = {};
const TEST: HostApproval = { approvalId: "a", provider: "claude", text: "npm test:*", repository: "web" };
const BASH: HostApproval = { approvalId: "b", provider: "claude", text: "Every Bash command", repository: "web", chat: { title: "Fix the build" } };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.resetAllMocks();
  page.generation++;
  for (const id of Object.keys(there)) delete there[id];
  hostApprovals.list.mockImplementation(async (id: string) => structuredClone(there[id] ?? []));
  hostApprovals.remove.mockImplementation(async (id: string, approvalId: string) => { there[id] = there[id]!.filter(row => row.approvalId !== approvalId); });
});
const settle = () => act(async () => { for (let n = 0; n < 5; n++) await new Promise(resolve => setTimeout(resolve)); });
async function show({ connected = true } = {}) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const draw = (now: boolean) => act(async () => { root.render(createElement(KeptApprovals, { machine: { hostId: "studio", pairing: "studio", name: "studio", connected: now } as never, surfaceActive: true })); });
  await draw(connected);
  await settle();
  return { parent, draw };
}
const button = (label: string) => document.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
const pressed = async (element: HTMLElement) => { element.focus(); await act(async () => element.click()); await settle(); };
const texts = () => [...document.querySelectorAll("code")].map(row => row.textContent);

it("shows nothing while nothing is allowed there", async () => {
  expect((await show()).parent.textContent).toBe("");
});

it("lists what is allowed with its agent and where, and takes one back at a time until none is left", async () => {
  there.studio = [TEST, BASH];
  const { parent } = await show();
  expect(parent.textContent).toBe("Allowed without askingnpm test:*Claude · webRemoveEvery Bash commandClaude · web · Only in “Fix the build”Remove");
  await pressed(button("Remove: npm test:*")!);
  expect(hostApprovals.remove).toHaveBeenCalledExactlyOnceWith("studio", "a");
  // The next one can be taken back right away with the keyboard.
  expect([texts(), document.activeElement]).toEqual([["Every Bash command"], button("Remove: Every Bash command")]);
  await pressed(button("Remove: Every Bash command")!);
  expect(parent.textContent).toBe("");
});

it("says when one couldn't be taken back, and nothing when only the answer was lost", async () => {
  there.studio = [TEST, BASH];
  await show();
  hostApprovals.remove.mockRejectedValueOnce(new Error("lost"));
  await pressed(button("Remove: npm test:*")!);
  expect([page.said.mock.calls.length, texts()]).toEqual([1, ["npm test:*", "Every Bash command"]]);
  hostApprovals.remove.mockImplementationOnce(async () => { there.studio = [BASH]; throw new Error("lost"); });
  await pressed(button("Remove: npm test:*")!);
  expect([page.said.mock.calls.length, texts()]).toEqual([1, ["Every Bash command"]]);
});

it("keeps the last known ones when it goes offline, and waits for the connection to take one back", async () => {
  there.studio = [TEST];
  const { draw } = await show();
  await draw(false);
  expect([texts(), button("Remove: npm test:*")!.getAttribute("aria-disabled"), button("Remove: npm test:*")!.dataset.reason]).toEqual([["npm test:*"], "true", "Connect to that computer first."]);
  await pressed(button("Remove: npm test:*")!);
  expect(hostApprovals.remove).not.toHaveBeenCalled();
});
