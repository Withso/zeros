// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { heardOfUpdate } from "../updating-computers";
import { getOrganizationStoreGeneration } from "../../team/team-store";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { setRemoteChatsKnown } from "../../../state/remote-workspace-catalog";
import { RemoteChatOffline, RemoteComputerExpired, useRemoteChatsOffline, useRemoteComputerExpired, useRemoteComputerOffline, useRemoteComputerPaused } from "../remote-computer-expired";
import type { RemoteHostsMessage } from "../../../platform/bridge/remote-host-bridge";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const key = remoteWorkspaceKey({ hostId: HOST, workspaceId: "22222222-2222-4222-8222-222222222222" });

function Workspace({ folder }: { folder: string }) {
  const name = useRemoteComputerExpired(folder), offline = useRemoteChatsOffline(folder);
  const without = useRemoteComputerPaused(folder) ? " paused" : " without files", files = useRemoteComputerOffline(folder) ? without : "";
  if (offline) return createElement("p", null, `offline${files}`);
  return name ? createElement(RemoteComputerExpired, { name }) : createElement("p", null, `private work${files}`);
}

it("takes the place of that computer's workspace until it answers, and of no other", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const bridge = new RemoteHostBridge({ active: () => true, commands: {} as RemoteHostCommands });
  const report = (change: Partial<RemoteHostView>) => act(() => bridge.apply({ kind: "hosts", enabled: true, hosts: [{
    hostId: HOST, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: false, state: null,
    grant: { repositories: { web: ["read"] } }, pairing: "a", ...change,
  }] }));
  setRemoteRouter(bridge);
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => {
    act(() => root.unmount());
    setRemoteRouter(null);
    parent.remove();
    vi.unstubAllGlobals();
  });
  act(() => root.render(["/Users/me/web", key].map(folder => createElement(Workspace, { key: folder, folder }))));
  report({ expired: true });
  expect(parent.textContent).toMatch(/^private workWork on studio is hidden/);
  expect(parent.textContent).toContain("Connect it to the internet");
  report({});
  expect(parent.textContent).toBe("private workprivate work without files");
  act(() => setRemoteChatsKnown(key, false));
  expect(parent.textContent).toBe("private workoffline without files");
  report({ paused: true });
  expect(parent.textContent).toBe("private workoffline paused");
  report({ connected: true });
  expect(parent.textContent).toBe("private workprivate work");
  act(() => setRemoteChatsKnown(key, true));
  act(() => root.render([key, "/local", "cloud://org/workspace"].map(folder =>
    createElement(RemoteChatOffline, { key: folder, chat: { id: "chat", folder } }))));
  report({ state: "unreachable", recovering: true });
  expect(parent.textContent).toBe("");
  report({ state: "unreachable", cause: "relay-host-offline" });
  expect(parent.textContent).toBe("Can’t be reached. It may be off or asleep.");
  report({ state: "unreachable", cause: "relay-unavailable" });
  expect(parent.textContent).toBe("Zeros can’t be reached.");
  report({ connected: true, cause: "offline" });
  expect(parent.textContent).toBe("This computer is offline.");
  report({ state: "relay-full" });
  expect(parent.textContent).toContain("as many devices");
  act(() => root.render(createElement(RemoteChatOffline, { chat: { id: "chat", folder: key } }, "Loading conversation…")));
  expect(parent.textContent).toContain("as many devices");
  report({ connected: true });
  expect(parent.textContent).toBe("Loading conversation…");
  report({ state: "unreachable", cause: "relay-unavailable" });
  expect(parent.textContent).toBe("Zeros can’t be reached.");
  report({ state: "device-key-changed", paused: true });
  expect.soft(parent.textContent).toContain("identity you added");
  for (const state of ["waiting", "updating"] as const) {
    report({ connected: true });
    heardOfUpdate(HOST, "a", getOrganizationStoreGeneration(), { state, available: "2.0.0", version: "1.0.0" });
    report({ reconnects: true, state: "relay-allowance-used", retryAt: Date.now() + 3600_000 });
    expect.soft(parent.textContent).toContain("connection allowance");
    report({ reconnects: true, state: "unreachable", cause: "relay-host-offline" });
    expect.soft(parent.textContent).toBe(state === "waiting" ? "Can’t be reached. It may be off or asleep." : "Updating to 2.0.0…");
  }
  report({ connected: true });
});

it("says right after a start that it is connecting, and Offline once nobody answered", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.resetModules();
  const [hooks, router, { RemoteHostBridge: Bridge }] = await Promise.all([import("../remote-computer-expired"), import("../../../platform/bridge/remote-router"), import("../../../platform/bridge/remote-host-bridge")]);
  const Lines = () => createElement("p", null, [hooks.useRemoteOfflineLine(key)("Offline. Connect."), hooks.useRemoteUnnamedLabel(key), hooks.useRemoteOfflineLine("/Users/me/web")("here")].join(" | "));
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); router.setRemoteRouter(null); parent.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  act(() => root.render(createElement(Lines)));
  // Before the app knows whether this person may use other computers.
  expect(parent.textContent).toBe("Connecting… | Connecting… | here");
  const bridge = new Bridge({ active: () => true, commands: {} as RemoteHostCommands });
  const report = (change: Partial<RemoteHostView>) => act(() => bridge.apply({ kind: "hosts", enabled: true, hosts: [{
    hostId: HOST, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: false, state: null,
    grant: { repositories: { web: ["read"] } }, pairing: "a", ...change,
  }] } as RemoteHostsMessage));
  act(() => router.setRemoteRouter(bridge));
  report({ reconnects: true });
  expect(parent.textContent).toBe("Connecting… | Connecting… | here");
  report({ reconnects: true, state: "unreachable" });
  expect(parent.textContent).toBe("Offline. Connect. | Offline | here");
  report({ reconnects: true, paused: true });
  expect(parent.textContent).toBe("Paused by Zeros. | Offline | here");
  // One set up on this Mac has no such mark, and the app tries it by itself.
  report({ carrier: "local" });
  expect(parent.textContent).toBe("Connecting… | Connecting… | here");
  // One that somebody disconnected isn't tried.
  report({});
  expect(parent.textContent).toBe("Offline. Connect. | Offline | here");
  report({ reconnects: true });
  act(() => vi.advanceTimersByTime(20_000));
  expect(parent.textContent).toBe("Offline. Connect. | Offline | here");
});
