// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const machine = vi.hoisted(() => ({ may: null as string | null }));
vi.mock("../../../platform/bridge/remote-host-bridge", async original => ({ ...await original<object>(), activeRemoteHostBridge: () => ({ mayChange: () => machine.may }) }));

import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { setActiveBridge } from "../../../platform/bridge/active-bridge";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import type { CloudWorkspaceDocument } from "../../../platform/cloud-workspaces";
import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog } from "../../../state/cloud-workspace-catalog";
import { subscribeCloudWorkspaceOpens } from "../../../state/cloud-workspace-open-intent";
import { placeState, terminalIn, wakePlace } from "../place";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const CLOUD = `cloud://${target.organizationId}/${target.workspaceId}`, LOCAL = "/repo";
const HOST = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: target.workspaceId }, THERE = remoteWorkspaceKey(HOST);
let version = 0, connected = true, capable: (folder?: string) => boolean = () => true, kind = "local";
const heard = new Set<() => void>();
const cloud = (status: string, more: Partial<CloudWorkspaceDocument> = {}) => acceptCloudWorkspaceDocument({
  id: target.workspaceId, organizationId: target.organizationId, teamId: target.organizationId, createdBy: "33333333-3333-4333-8333-333333333333", name: "w-1",
  placement: "cloud", status, version: ++version, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z", deletedAt: null, error: null,
  capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null }, repository: { forge: "github.com", owner: "acme", name: "shop", revision: "main" },
  generation: { number: 1, architecture: "linux/amd64", observedState: status, lastObservedAt: null, resources: { cpuMillicores: 4000, memoryMiB: 8192, storageMiB: 32768 } }, ...more,
});
const connection = (value: boolean) => { connected = value; for (const listener of [...heard]) listener(); };

beforeEach(() => {
  connected = true; capable = () => true; kind = "local"; machine.may = null;
  clearCloudWorkspaceCatalog();
  setActiveBridge({
    get status() { return connected ? "connected" : "disconnected"; }, get executionIdentity() { return { kind }; },
    supportsEngineCapability: (_name: string, folder?: string) => capable(folder), on: () => () => {},
    onStatusChange: (listener: () => void) => { heard.add(listener); return () => heard.delete(listener); },
  } as unknown as RuntimeClient);
});
afterEach(() => { setActiveBridge(null); clearCloudWorkspaceCatalog(); expect(heard.size).toBe(0); });

describe("where Run works", () => {
  it("is this Mac, once its engine starts terminals with a command", () => {
    expect(placeState(LOCAL)).toBe("ready");
    capable = () => false;
    expect(placeState(LOCAL)).toBeNull();
  });

  it("is a running cloud workspace whose worker knows it, for a person who may write", () => {
    cloud("ready");
    expect(placeState(CLOUD)).toBe("ready");
    capable = folder => folder !== CLOUD;
    expect(placeState(CLOUD)).toBeNull();
    capable = () => true;
    cloud("ready", { capabilities: { canWrite: false, canManage: false, canStart: false, startUnavailableReason: null } });
    expect(placeState(CLOUD)).toBeNull();
    cloud("archived");
    expect(placeState(CLOUD)).toBeNull();
    clearCloudWorkspaceCatalog();
    expect(placeState(CLOUD)).toBeNull();
  });

  it("wakes a cloud workspace that use still wakes, and is off for one that only its button wakes", () => {
    connected = false;
    cloud("stopped");
    expect(placeState(CLOUD)).toBe("wakes");
    cloud("stopped", { wakesOnUseUntil: new Date(Date.now() + 60_000).toISOString() });
    expect(placeState(CLOUD)).toBe("wakes");
    cloud("stopped", { wakesOnUseUntil: null });
    expect(placeState(CLOUD)).toBe("asleep");
    cloud("failed", { wakesOnUseUntil: null });
    expect(placeState(CLOUD)).toBe("asleep");
  });

  it("is another computer as far as the person's rights and its version go", () => {
    expect(placeState(THERE)).toBeNull();
    machine.may = "yes";
    expect(placeState(THERE)).toBe("ready");
    machine.may = "not-connected";
    expect(placeState(THERE)).toBe("away");
  });

  it("names terminals after the workspace they are in", () => {
    expect(terminalIn(LOCAL, "pty-1")).toBe("pty-1");
    expect(terminalIn(CLOUD, "pty-1")).toBe(`cloud:${target.organizationId}:${target.workspaceId}:pty-1`);
    expect(terminalIn(THERE, "pty-1")).toContain(HOST.hostId);
  });
});

describe("waking for a command", () => {
  const wake = () => { const stop = new AbortController(), result = vi.fn(); void wakePlace(CLOUD, stop.signal).then(result); return { stop, result }; };
  const settled = () => new Promise(resolve => setTimeout(resolve));

  it("asks for the workspace as its message box does, and is done once it answers", async () => {
    connected = false;
    cloud("stopped", { wakesOnUseUntil: new Date(Date.now() + 60_000).toISOString() });
    const opened = vi.fn(), off = subscribeCloudWorkspaceOpens(opened), { result } = wake();
    off();
    expect(opened.mock.calls.map(call => call[2])).toEqual(["use"]);
    cloud("waking", { wakesOnUseUntil: null });
    await settled();
    expect(result).not.toHaveBeenCalled();
    cloud("ready");
    connection(true);
    await settled();
    expect(result.mock.calls).toEqual([[true]]);
  });

  it("says no when the start fails, when the worker can't do it, and when the person stops", async () => {
    connected = false;
    cloud("stopped", { wakesOnUseUntil: new Date(Date.now() + 60_000).toISOString() });
    const failed = wake();
    cloud("waking", { wakesOnUseUntil: null });
    cloud("failed", { wakesOnUseUntil: null });
    await settled();
    expect(failed.result.mock.calls).toEqual([[false]]);

    cloud("stopped", { wakesOnUseUntil: new Date(Date.now() + 60_000).toISOString() });
    const old = wake();
    capable = () => false;
    connection(true);
    await settled();
    expect(old.result.mock.calls).toEqual([[false]]);

    connected = false;
    const stopped = wake();
    stopped.stop.abort();
    await settled();
    expect(stopped.result.mock.calls).toEqual([[false]]);
  });
});
