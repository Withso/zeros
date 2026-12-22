// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteHistoryAction, RemoteHostCommands, RemoteHostsMessage, RemoteHostView } from "../../../platform/bridge/remote-host-bridge";
import { startRemoteWorkspaces, type RemoteWorkspacesRuntime } from "../../remote-hosts/remote-workspaces-sync";
import { OfflineChats } from "../offline-chats";

const toasts = vi.hoisted(() => vi.fn());
vi.mock("../internal-features", () => ({ isInternalFeatureActive: () => true, useInternalFeatureActive: () => true }));
vi.mock("../../../shared/ui/primitives/elements", async load => {
  const real = await load<typeof import("../../../shared/ui/primitives/elements")>();
  return { ...real, toast: Object.assign(() => {}, real.toast, { error: toasts }) };
});

const hosts: RemoteHostView[] = ["Studio", "Build"].map((name, index) => ({
  hostId: `${index + 1}1111111-1111-4111-8111-111111111111`, name, hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null,
  repositoryLabels: {}, connected: true, state: null, grant: { repositories: { web: ["read"] } }, pairing: `pairing-${index}`,
  ...(index && { historyProhibited: true as const }),
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  toasts.mockReset();
});

async function open(ok = true) {
  const kept = { on: false, count: 0, bytes: 0 }, actions: RemoteHistoryAction[] = [];
  const history = async (action: RemoteHistoryAction) => {
    if (action.do === "state") return { ok: true, result: { ...kept } };
    if (action.do !== "keep" && action.do !== "clear") return { ok: true, result: {} };
    actions.push(action);
    if (!ok) return { ok: false, reason: "unavailable" };
    if (action.do === "keep") Object.assign(kept, action.on ? { on: true, count: 2, bytes: 4_100_000 } : { on: false, count: 0, bytes: 0 });
    else Object.assign(kept, { count: 0, bytes: 0 });
    return { ok: true };
  };
  const stop = startRemoteWorkspaces({
    commands: { history, list: async () => ({ enabled: true, hosts }) } as unknown as RemoteHostCommands,
    pairing: {} as RemoteWorkspacesRuntime["pairing"], report: async () => ({ enabled: true }),
    listen: async (_: (message: RemoteHostsMessage) => void) => () => {}, active: () => true,
  });
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(async () => {
    await act(async () => { root.unmount(); stop(); });
    parent.remove();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(createElement(OfflineChats)));
  await vi.waitFor(() => expect(parent.querySelector('[role="switch"]')).not.toBeNull());
  const control = () => parent.querySelector<HTMLButtonElement>('[role="switch"]')!;
  const press = (button: HTMLElement) => act(async () => { button.click(); });
  return { parent, control, press, actions, on: () => control().getAttribute("aria-checked") === "true" };
}

const answer = (text: string) => [...document.querySelectorAll<HTMLElement>("[role=dialog] button")].find(button => button.textContent === text)!;

it("saves until switched off, asks before that deletes chats, and doesn't ask when there are none", async () => {
  const { parent, control, press, actions, on } = await open();
  expect(on()).toBe(false);
  await press(control());
  await vi.waitFor(() => expect(parent.textContent).toContain("2 chats · 4.1 MB"));
  expect(on()).toBe(true);
  await press(control());
  await vi.waitFor(() => expect(document.querySelector("[role=dialog]")!.textContent).toContain("Stop saving chats?This deletes the 2 chats saved on this Mac. The chats on your machines stay."));
  await press(answer("Cancel"));
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(on()).toBe(true);
  await press(control());
  await vi.waitFor(() => expect(answer("Delete")).toBeDefined());
  await press(answer("Delete"));
  await vi.waitFor(() => expect(on()).toBe(false));
  await press(control());
  await vi.waitFor(() => expect(parent.textContent).toContain("2 chats · 4.1 MB"));
  await press([...parent.querySelectorAll("button")].find(button => button.textContent === "Clear")!);
  await vi.waitFor(() => expect(parent.textContent).not.toContain("Saved chats"));
  expect(on()).toBe(true);
  await press(control());
  await vi.waitFor(() => expect(on()).toBe(false));
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(actions).toEqual([{ do: "keep", on: true }, { do: "keep", on: false }, { do: "keep", on: true }, { do: "clear" }, { do: "keep", on: false }]);
});

it("names a machine whose organization forbids it", async () => {
  const { parent } = await open();
  expect(parent.textContent).toContain("BuildIts organization doesn't allow saving chats.");
  expect(parent.textContent).not.toContain("StudioIts organization");
});

it("goes back to what this Mac really does when it couldn't change, and says so", async () => {
  const { control, press, on } = await open(false);
  await press(control());
  await vi.waitFor(() => expect(toasts).toHaveBeenCalledExactlyOnceWith("Couldn't save chats on this Mac."));
  await vi.waitFor(() => expect(on()).toBe(false));
});
