// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { setRemoteChatsKnown } from "../../../state/remote-workspace-catalog";
import { RemoteComputerExpired, useRemoteChatsOffline, useRemoteComputerExpired, useRemoteComputerOffline, useRemoteComputerPaused } from "../remote-computer-expired";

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
});
