// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const HOST = "33333333-3333-4333-8333-333333333333", KEY = `remote://${HOST}/44444444-4444-4444-8444-444444444444`;
const bridge = vi.hoisted(() => ({ sharing: vi.fn(), share: vi.fn() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => bridge }));
const toasts = vi.hoisted(() => vi.fn());
vi.mock("../../../shared/ui/primitives/elements", async load => {
  const real = await load<typeof import("../../../shared/ui/primitives/elements")>();
  return { ...real, toast: Object.assign(() => {}, real.toast, { error: toasts }) };
});
const members = vi.hoisted(() => ({ known: true }));
vi.mock("../../settings/machine-people-store", () => ({
  useMachineOrganizations: () => new Map([[HOST, "org"]]),
  useOrganizationMembers: (organization: string | null) => organization && members.known ? new Map(["priya", "alex1", "alex2"].map(id => [id, { email: `${id}@example.invalid` }])) : null,
}));

import { REMOTE_UNSUPPORTED_MESSAGE, RemoteRefusedError, remoteUnsupportedError } from "../../../platform/bridge/remote-unavailable";
import { RemoteShareDialog } from "../remote-share-dialog";

const CHANGED = "Who can see this workspace changed. Check it, then try again.";
const access = (visibility: string, sharedWith: string[] = [], revision = 1) => ({
  sharing: { visibility, sharedWith: sharedWith.map(accountId => ({ accountId, name: accountId })), revision },
  candidates: { project: "Zeros", people: [["priya", "Priya Nair"], ["alex1", "Alex"], ["alex2", "Alex"]].map(([accountId, name]) => ({ accountId, name })), cut: false },
});
beforeEach(() => { vi.resetAllMocks(); members.known = true; vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); bridge.sharing.mockResolvedValue(access("private")); });

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
async function open() {
  const parent = document.createElement("div"), onClose = vi.fn();
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); document.body.innerHTML = ""; });
  await act(async () => { root.render(createElement(RemoteShareDialog, { workspaceKey: KEY, name: "boston", machine: "studio-linux", onClose })); });
  await settle();
  return onClose;
}
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const click = async (element: HTMLElement | null | undefined) => { if (!element) throw new Error("Nothing to click"); await act(async () => element.click()); await settle(); };
const option = (value: string) => dialog().querySelector<HTMLElement>(`[role=radio][value=${value}]`);
const boxes = () => [...dialog().querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
const button = (text: string) => [...dialog().querySelectorAll("button")].find(element => element.textContent === text);

it("starts from who sees it now, and saves what the owner chose against what they were shown", async () => {
  bridge.sharing.mockResolvedValue(access("shared", ["priya"], 7));
  const onClose = await open();
  expect(dialog().textContent).toContain("Share bostonChoose who can open this workspace on studio-linux.");
  expect(dialog().textContent).toContain("Everyone in Zeros");
  expect(boxes().map(box => box.checked)).toEqual([true, false, false]);
  await click(boxes()[1]);
  await click(button("Save"));
  expect(bridge.share).toHaveBeenCalledExactlyOnceWith(KEY, { visibility: "shared", accounts: ["priya", "alex1"], expectedRevision: 7 });
  expect(onClose).toHaveBeenCalledOnce();
});

it("names nobody unless people are chosen, and needs one when they are", async () => {
  await open();
  await click(option("shared"));
  expect(button("Save")!.disabled).toBe(true);
  await click(boxes()[0]);
  await click(option("project"));
  await click(button("Save"));
  expect(bridge.share).toHaveBeenCalledWith(KEY, { visibility: "project", accounts: [], expectedRevision: 1 });
});

it("tells two people of one name apart", async () => {
  await open();
  await click(option("shared"));
  expect(dialog().textContent).toContain("alex2@example.invalid");
});

it("lets nobody pick between two who look the same", async () => {
  members.known = false;
  await open();
  await click(option("shared"));
  expect(boxes().map(box => box.disabled)).toEqual([false, true, true]);
});

it("keeps the owner's choice when sharing changed meanwhile, and saves it next against what it is now", async () => {
  const onClose = await open();
  await click(option("shared"));
  await click(boxes()[0]);
  bridge.sharing.mockResolvedValue(access("project", [], 2));
  bridge.share.mockRejectedValueOnce(new RemoteRefusedError("access-changed"));
  await click(button("Save"));
  expect(toasts).toHaveBeenCalledExactlyOnceWith(CHANGED);
  expect(dialog().querySelector("[role=alert]")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  expect(boxes()[0]!.checked).toBe(true);
  await click(button("Save"));
  expect(bridge.share).toHaveBeenLastCalledWith(KEY, { visibility: "shared", accounts: ["priya"], expectedRevision: 2 });
});

it("believes the computer, not a lost answer", async () => {
  const onClose = await open();
  await click(option("project"));
  bridge.share.mockRejectedValue(new RemoteRefusedError("uncertain"));
  await click(button("Save"));
  expect(onClose).not.toHaveBeenCalled();
  expect(toasts).toHaveBeenCalledExactlyOnceWith("That didn’t work. Try again.");
  bridge.sharing.mockResolvedValue(access("project", [], 2));
  await click(button("Save"));
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([
  [new RemoteRefusedError("owner-required"), "Only the owner of this workspace can change who sees it."],
  [new RemoteRefusedError("not-a-member"), "Your account no longer has access to this computer. Ask its administrator."],
  [remoteUnsupportedError("workspace.access"), REMOTE_UNSUPPORTED_MESSAGE],
])("offers no choice it can't keep: %s", async (error, words) => {
  bridge.sharing.mockRejectedValue(error);
  await open();
  expect(dialog().querySelector("[role=alert]")!.textContent).toContain(words);
  expect(dialog().querySelectorAll("[role=radio]")).toHaveLength(0);
  expect(button("Save")!.disabled).toBe(true);
});
