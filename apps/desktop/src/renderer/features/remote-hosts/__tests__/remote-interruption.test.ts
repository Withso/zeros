// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteInterruptionNotice } from "../remote-interruption";

const h = vi.hoisted(() => ({ bridge: null as unknown, listeners: new Set<() => void>(), error: vi.fn() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: h.error } }));

const target = { hostId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }, chatId = remoteScopedId(target, crypto.randomUUID());

it("follows renames, access and other devices, saving once without touching an offline draft or its files", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("crypto", webcrypto);
  const choice = { modeId: "plan", modelId: "model", effort: "high" };
  const host = { organizationId: null as string | null, name: "studio-linux", pairing: "a", grant: { repositories: { web: ["read", "run-agent"] } }, noAccess: false };
  const saved = vi.fn(), drafts = { get: vi.fn(), set: vi.fn() };
  let idle = true, scope = "offline", allowed = false;
  h.bridge = {
    host: () => host, connected: () => scope !== "offline", accessKey: () => scope,
    panelHost: () => ({ access: async () => ({ may: { agents: allowed } }) }),
    rows: { subscribe: () => () => {}, view: () => [{ ...target, key: remoteWorkspaceKey(target), pairing: "a", repository: { repositoryId: "web" } }] },
    queues: { drafts, act: saved, subscribe: () => () => {}, canContinue: () => idle, choice: () => choice },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); vi.unstubAllGlobals(); });
  const draw = (last = true, active = true, turnId = "first") => act(async () => root.render(createElement(RemoteInterruptionNotice,
    { chatId, target, turnId, interruption: "restart-saved", active, last })));
  const click = () => parent.querySelector("button");
  const change = () => act(async () => { for (const listen of [...h.listeners]) listen(); });
  await draw(false);
  expect(parent.textContent).toBe("studio-linux restarted before this reply finished. The work up to here is saved.");
  expect(click()).toBeNull();
  await draw(true, false);
  expect(click()).toBeNull();
  await draw();
  expect(click()?.textContent?.trim()).toBe("Continue");
  host.name = "studio"; host.noAccess = true;
  await change();
  expect(parent.textContent).toContain("studio restarted");
  expect(click()).toBeNull();
  host.noAccess = false; host.grant.repositories.web = ["read"];
  await change();
  expect(click()).toBeNull();
  host.grant.repositories.web.push("run-agent"); idle = false;
  await change();
  expect(click()).toBeNull();
  idle = true;
  await change();
  let reject!: () => void;
  saved.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
  await act(async () => { const button = click()!; button.click(); button.click(); });
  expect(click()).toBeNull();
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  expect(saved.mock.calls[0]).toEqual([chatId, { do: "save", text: "Continue. Your last change may be unfinished, so check it first.", operationId: expect.any(String), ...choice }]);
  await act(async () => reject());
  expect(click()?.textContent?.trim()).toBe("Continue");
  expect(h.error).toHaveBeenCalledOnce();
  expect(drafts.get).not.toHaveBeenCalled();
  expect(drafts.set).not.toHaveBeenCalled();

  // The save succeeded, but reading back the queue failed. Reopen before retrying.
  await draw(false);
  await draw();
  await act(async () => click()!.click());
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
  expect(saved.mock.calls[1]).toEqual(saved.mock.calls[0]);
  await draw(true, true, "later");
  await act(async () => click()!.click());
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(3));
  expect(saved.mock.calls[2]![1].operationId).not.toBe(saved.mock.calls[0]![1].operationId);

  host.organizationId = "org";
  scope = "shared";
  await change();
  expect(click()).toBeNull();
  allowed = true;
  scope = "granted";
  await change();
  expect(click()).not.toBeNull();
  allowed = false;
  scope = "revoked";
  await change();
  expect(click()).toBeNull();
  scope = "offline";
  await change();
  expect(click()).toBeNull();
});
