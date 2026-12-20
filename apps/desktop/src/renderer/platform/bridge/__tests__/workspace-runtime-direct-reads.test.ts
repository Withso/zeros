import { afterEach, describe, expect, it, vi } from "vitest";

const direct = vi.hoisted(() => ({ route: vi.fn() }));
vi.mock("../direct-reads", () => ({ routeCloudRead: direct.route }));

import { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer, type WorkspaceRuntimeOptions } from "../workspace-runtime-client";
import { cloudWorkspaceKey, type CloudWorkspaceTarget } from "../cloud-workspace-key";
import type { CloudReadRoute } from "../direct-reads";

const a: CloudWorkspaceTarget = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const ROOT = "/home/user/Owner/repo";

function peer(status = "connected") {
  const relayReply = async (message: Record<string, unknown>) => ({ type: "WORKSPACE_RESPONSE", op: message.op,
    result: message.op === "chats.list" ? { chats: [], chatDeletions: [] } : { via: "relay", path: `${ROOT}/a.ts` } });
  const request = vi.fn(relayReply), requestConnected = vi.fn(relayReply);
  const client = {
    request, requestConnected, status, engineInstanceId: "instance-1", executionIdentity: { kind: "cloud", ...a },
    on: () => () => {}, onStatusChange: () => () => {}, send: vi.fn(),
  } as unknown as RuntimeClient;
  return { peer: { client, scope: { ...a, root: ROOT, engineWorkspaceId: "local-main" }, release: vi.fn() } as CloudPeer, request, requestConnected };
}
function setup(options: Partial<WorkspaceRuntimeOptions> = {}, status = "connected") {
  const p = peer(status);
  const client = new WorkspaceRuntimeClient({ open: vi.fn(async () => p.peer), workspaces: () => [], ...options });
  return { client, ...p };
}
const gitCalls = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.filter(([message]) => (message as { op?: unknown }).op === "git.status");
const routed = () => (direct.route.mock.calls as Array<[CloudReadRoute]>).filter(([route]) => route.native.op === "git.status").map(([route]) => route);
const gitStatus = { type: "WORKSPACE_REQUEST", op: "git.status", params: { cwd: cloudWorkspaceKey(a) } } as never;

afterEach(() => { direct.route.mockReset(); vi.restoreAllMocks(); });

describe("cloud request choke point", () => {
  it("without the directReads option every cloud request goes over the relay as before", async () => {
    const f = setup();
    try {
      await f.client.request(gitStatus);
      expect(direct.route).not.toHaveBeenCalled();
      expect(gitCalls(f.request)).toHaveLength(1);
    } finally { f.client.dispose(); }
  });

  it("Local requests never reach the choke point, even with the option on", async () => {
    const localRequest = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { via: "local" } } as never);
    const localConnected = vi.spyOn(RuntimeClient.prototype, "requestConnected").mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { via: "local" } } as never);
    const gate = vi.fn(() => "7");
    const f = setup({ directReads: gate });
    try {
      for (const op of ["git.status", "file.read", "fs.listDir"]) {
        const local = { type: "WORKSPACE_REQUEST", op, params: { cwd: "/Users/me/repo", path: "a.ts" } } as never;
        await f.client.request(local);
        await f.client.requestConnected(local);
      }
      expect(direct.route).not.toHaveBeenCalled();
      expect(gate).not.toHaveBeenCalled();
      expect(localRequest).toHaveBeenCalledTimes(3);
      expect(localConnected).toHaveBeenCalledTimes(3);
    } finally { f.client.dispose(); }
  });

  it("routes a translated cloud request with the relay peer's instance and the gate's revision", async () => {
    const gate = vi.fn((_target: CloudWorkspaceTarget) => "7");
    const f = setup({ directReads: gate });
    direct.route.mockImplementation(async (route: CloudReadRoute) => route.native.op !== "git.status" ? route.relay()
      : ({ type: "WORKSPACE_RESPONSE", op: route.native.op, result: { via: "direct" } }));
    try {
      const response = await f.client.request(gitStatus) as unknown as { result: { via: string } };
      expect(gitCalls(f.request)).toHaveLength(0);
      const [route] = routed() as [CloudReadRoute];
      expect(route).toMatchObject({ workspaceId: a.workspaceId, relayInstanceId: "instance-1", dialRevision: "7", options: 5000 });
      // The worker's native frame: the cloud key is already translated to its checkout, exactly as the relay carries it.
      expect(route.native).toMatchObject({ type: "WORKSPACE_REQUEST", op: "git.status" });
      expect(JSON.stringify(route.native)).not.toContain(cloudWorkspaceKey(a));
      expect(gate).toHaveBeenCalledWith(expect.objectContaining(a));
      expect(response.result.via).toBe("direct");
      // Its relay leg is the peer's own request.
      await route.relay();
      expect(gitCalls(f.request)).toHaveLength(1);
    } finally { f.client.dispose(); }
  });

  it("a disconnected relay peer offers no instance, so its reads stay on the relay", async () => {
    const f = setup({ directReads: () => "7" }, "connecting");
    direct.route.mockImplementation(async (route: CloudReadRoute) => route.relay());
    try {
      await f.client.request(gitStatus).catch(() => {});
      for (const route of routed()) expect(route.relayInstanceId).toBeUndefined();
    } finally { f.client.dispose(); }
  });

  it("a passive read (requestConnected) uses the same choke point and keeps its connected-only relay leg", async () => {
    const f = setup({ directReads: () => undefined });
    direct.route.mockImplementation(async (route: CloudReadRoute) => route.relay());
    try {
      await f.client.warmWorkspace(a);
      await f.client.requestConnected(gitStatus);
      expect(routed()).toHaveLength(1);
      expect(routed()[0]!.dialRevision).toBeUndefined();
      expect(gitCalls(f.requestConnected)).toHaveLength(1);
      expect(gitCalls(f.request)).toHaveLength(0);
    } finally { f.client.dispose(); }
  });
});

it("never forwards Design source operations to the ordinary cloud bridge", async () => {
  const open = vi.fn();
  const f = setup({ open });
  try {
    const request = { type: "WORKSPACE_REQUEST", op: "design.source.write", params: { cwd: cloudWorkspaceKey(a), source: "private" } } as never;
    await expect(f.client.request(request)).rejects.toThrow(/direct workspace/);
    await expect(f.client.requestConnected(request)).rejects.toThrow(/direct workspace/);
    const unscoped = { type: "WORKSPACE_REQUEST", op: "design.source.read", params: { workspaceId: a.workspaceId } } as never;
    await expect(f.client.request(unscoped)).rejects.toThrow(/direct workspace/);
    for (const op of ["design.preview.catalog", "design.preview.render", "design.layers.read", "design.layers.apply"]) {
      const message = { type: "WORKSPACE_REQUEST", op, params: { cwd: cloudWorkspaceKey(a) } } as never;
      await expect(f.client.request(message)).rejects.toThrow(/direct workspace/);
      await expect(f.client.requestConnected(message)).rejects.toThrow(/direct workspace/);
      expect(() => f.client.send(message)).toThrow(/direct workspace/);
    }
    expect(() => f.client.send(request)).toThrow(/direct workspace/);
    expect(open).not.toHaveBeenCalled();
    expect(direct.route).not.toHaveBeenCalled();
  } finally { f.client.dispose(); }
});
