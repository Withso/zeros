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
async function show({ onPage = true, connected = true } = {}) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  await act(async () => { root.render(createElement(KeptApprovals, { machines: [{ hostId: "studio", pairing: "studio", name: "studio", connected }] as never, onPage, surfaceActive: true })); });
  await settle();
  return parent;
}
const button = (label: string) => document.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
const pressed = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");

it("shows nothing while nothing is allowed there", async () => {
  expect(((await show()).firstElementChild as HTMLElement).hidden).toBe(true);
});

it("lists what is allowed with its agent and where, and takes one back at a time until none is left", async () => {
  there.studio = [TEST, BASH];
  const parent = await show();
  expect([(parent.firstElementChild as HTMLElement).hidden, parent.textContent]).toEqual([false, expect.stringContaining("2 approvals")]);
  await pressed(button("Allowed without asking on studio: 2")!);
  expect([...dialog()!.querySelectorAll("li")].map(row => row.textContent)).toEqual(["npm test:*Claude · webRemove", "Every Bash commandClaude · web · Only in “Fix the build”Remove"]);
  await pressed(button("Remove: npm test:*")!);
  expect(hostApprovals.remove).toHaveBeenCalledExactlyOnceWith("studio", "a");
  expect([dialog()!.querySelectorAll("li").length, parent.textContent]).toEqual([1, expect.stringContaining("1 approval")]);
  await pressed(button("Remove: Every Bash command")!);
  expect([dialog(), (parent.firstElementChild as HTMLElement).hidden]).toEqual([null, true]);
});

it("says when one couldn't be taken back, and nothing when only the answer was lost", async () => {
  there.studio = [TEST, BASH];
  await show();
  await pressed(button("Allowed without asking on studio: 2")!);
  hostApprovals.remove.mockRejectedValueOnce(new Error("lost"));
  await pressed(button("Remove: npm test:*")!);
  expect([page.said.mock.calls.length, dialog()!.querySelectorAll("li").length]).toEqual([1, 2]);
  hostApprovals.remove.mockImplementationOnce(async () => { there.studio = [BASH]; throw new Error("lost"); });
  await pressed(button("Remove: npm test:*")!);
  expect([page.said.mock.calls.length, dialog()!.querySelectorAll("li").length]).toEqual([1, 1]);
});

it("names the computer where it isn't its own page, and waits for the connection", async () => {
  there.studio = [TEST];
  expect((await show({ onPage: false })).textContent).toContain("studio");
  await pressed(button("Allowed without asking on studio: 1")!);
  expect(dialog()).not.toBeNull();
  await pressed([...dialog()!.querySelectorAll("button")].find(row => row.textContent === "Done")!);
  expect(dialog()).toBeNull();
});
