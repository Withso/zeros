// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { MachinePermissionDialog, OfflineChatsGroup, OrganizationOfflineChats } from "../machine-controls";

function mount(element: React.ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => {
    act(() => root.unmount());
    parent.remove();
    vi.unstubAllGlobals();
  });
  act(() => root.render(element));
  return parent;
}

it("keeps the organization's offline rule off until the owner changes it", () => {
  const onChange = vi.fn();
  const parent = mount(createElement(OrganizationOfflineChats, { enabled: false, onChange }));
  const control = parent.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(parent.textContent).toContain("Members may save this organization's machine chats on their devices.");
  act(() => control.click());
  expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
  expect(control.getAttribute("aria-checked")).toBe("false");
});

it("shows only supplied chat counts and delegates Clear to the owner", () => {
  const onClear = vi.fn();
  const parent = mount(createElement(OfflineChatsGroup, { enabled: true, onChange: vi.fn(), saved: { count: 12, bytes: 4100000, onClear } }));
  expect(parent.textContent).toContain("12 chats · 4.1 MB");
  act(() => [...parent.querySelectorAll("button")].find(x => x.textContent === "Clear")!.click());
  expect(onClear).toHaveBeenCalledOnce();
});

it.each([
  ["untracked", "Show untracked files?", "such as .env.", "Keep hidden", "Show"],
  ["terminal", "Allow a full terminal?", "MacBook Air could run any command as you, use the network and read every file on this Mac. Its agents could do the same without asking.", "Keep limited", "Allow full terminal"],
] as const)("keeps %s permission limited on dismissal or refusal", (kind, title, detail, reject, allow) => {
  const onAnswer = vi.fn();
  const request = kind === "terminal" ? { kind, device: "MacBook Air" } as const : { kind } as const;
  mount(createElement(MachinePermissionDialog, { request, onAnswer }));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain(title);
  expect(dialog.textContent).toContain(detail);
  const buttons = [...dialog.querySelectorAll("button")];
  expect(onAnswer).not.toHaveBeenCalled();
  for (const label of ["Close", reject, allow]) {
    act(() => buttons.find(x => (x.getAttribute("aria-label") ?? x.textContent) === label)!.click());
    expect(onAnswer).toHaveBeenLastCalledWith(label === allow);
  }
  expect(onAnswer).toHaveBeenCalledTimes(3);
});

it("answers only the current local host question and drops a withdrawn one", async () => {
  let receive!: (value: unknown) => void;
  const invoke = vi.fn(async () => true);
  const off = vi.fn();
  vi.stubGlobal("__ZEROS_NATIVE__", { invoke, on: (event: string, handler: typeof receive) => {
    expect(event).toBe("machine-permission");
    receive = handler;
    return off;
  } });
  const { MachinePermissionPrompt } = await import("../machine-permission-prompt");
  mount(createElement(MachinePermissionPrompt));
  await act(async () => receive({ id: "one", request: { kind: "terminal", device: "Office" } }));
  expect(document.body.textContent).toContain("Office");
  await act(async () => receive({ id: "one", request: null }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => receive({ id: "two", request: { kind: "untracked" } }));
  await act(async () => receive({ id: "one", request: null }));
  act(() => [...document.querySelectorAll("button")].find(x => x.textContent === "Show")!.click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith("remote_hosts_consent_answer", { id: "two", allowed: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
