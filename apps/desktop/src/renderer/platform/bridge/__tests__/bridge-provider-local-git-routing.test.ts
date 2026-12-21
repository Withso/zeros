import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer, type WorkspaceRuntimeOptions } from "../workspace-runtime-client";
import { cloudWorkspaceKey, type CloudWorkspaceTarget } from "../cloud-workspace-key";
import { desktopCloudHistory } from "../cloud-transcript-authority";

const organizationId = "11111111-1111-4111-8111-111111111111";
const cloud = { organizationId, workspaceId: "22222222-2222-4222-8222-222222222222" };

afterEach(() => vi.restoreAllMocks());

/** Evaluate production routing rather than replicating its Local/cloud predicates in the fixture. */
function providerRouting(open: WorkspaceRuntimeOptions["open"]) {
  const source = ts.createSourceFile("use-bridge.tsx", readFileSync(new URL("../use-bridge.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression: ts.NewExpression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "WorkspaceRuntimeClient") expression = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!expression) throw new Error("Bridge routing factory missing");
  const document = vi.fn((_target: CloudWorkspaceTarget) => ({ status: "ready", deletedAt: null, generation: { number: 7 }, capabilities: { canWrite: true },
    repository: { owner: "Owner", name: "repo" } }));
  const selection = { folder: null as string | null };
  const wake = { target: null as CloudWorkspaceTarget | null };
  const designEngine = {
    request: vi.fn(async (message: Record<string, unknown>) => ({ type: "WORKSPACE_RESPONSE", op: message.op, result: { snapshot: null } })),
    capabilities: vi.fn((_key: string): ReadonlySet<string> | undefined => new Set(["design.source.write"])),
  };
  const context: Record<string, unknown> = {
    requestCloudDesignEngine: designEngine.request, cloudDesignEngineCapabilities: designEngine.capabilities,
    WorkspaceRuntimeClient: class { constructor(options: WorkspaceRuntimeOptions) { context.routing = options; } },
    openCloudV2Runtime: open, getCloudWorkspaceRows: () => [], cloudWorkspaceCatalogConfirmed: () => false,
    canReadCloudWorkspace: (doc: unknown) => !!doc, cloudWorkspaceDocument: document, cloudCatalogGeneration: () => 1,
    cloudWorkspaceStopVersion: () => 0, isCloudWorkspaceLifecyclePending: () => false, cloudWorkspaceOperation: vi.fn(),
    cloudWorkspaceKey, getActiveWorkspaceFolder: () => selection.folder,
    cloudWorkspaceLifecycleTask: (target: CloudWorkspaceTarget, operation: string) =>
      operation === "wake" && wake.target && cloudWorkspaceKey(target) === cloudWorkspaceKey(wake.target) ? Promise.resolve() : undefined,
    desktopCloudHistory: { ...desktopCloudHistory, readHistory: vi.fn(async () => ({ chats: [], chatDeletions: [] })) },
    cloudV2CheckoutPath: (doc: { repository: { owner: string; name: string } }) => `/home/user/${doc.repository.owner}/${doc.repository.name}`,
  };
  vm.runInNewContext(ts.transpileModule(expression.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return { routing: context.routing as WorkspaceRuntimeOptions, document, selection, wake, designEngine };
}

function fakePeer(target: CloudWorkspaceTarget) {
  const request = vi.fn(async (message: Record<string, unknown>) => ({ type: "WORKSPACE_RESPONSE", op: message.op,
    result: message.op === "chats.list" ? { chats: [], chatDeletions: [] } : { workspaces: [] } }));
  const client = { request, send: vi.fn(), status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as unknown as RuntimeClient;
  const peer: CloudPeer = { client, scope: { ...target, root: "/home/user/Owner/repo", engineWorkspaceId: target.workspaceId },
    runtimeId: target.workspaceId, generation: 7, release: vi.fn() };
  return { peer, request };
}

describe("BridgeProvider Local Git routing", () => {
  it.each([null, organizationId])(
    "keeps local-placement Git on the sidecar for owner %s while a cloud peer is open",
    async (owner) => {
      const peer = fakePeer(cloud);
      const open = vi.fn(async () => peer.peer);
      const row = { id: "ws_local", path: "/local/repository/worktree", placement: "local", organizationId: owner };
      const factory = providerRouting(open);
      const client = new WorkspaceRuntimeClient({ ...factory.routing, workspaces: () => [row] });
      try {
        await client.warmWorkspace(cloud);
        // Wait for the peer's background chat read before measuring Local Git requests.
        await vi.waitFor(() => expect(peer.request).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 0));
        open.mockClear();
        peer.request.mockClear();
        factory.document.mockClear();
        const response = { type: "WORKSPACE_RESPONSE", result: { ok: true } };
        const local = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue(response as never);
        for (const op of ["git.fetch", "git.pull", "git.push"]) {
          const message = {
            type: "WORKSPACE_REQUEST" as const,
            op,
            params: { workspaceId: row.id, remote: "origin", strategy: "rebase", autoStash: true },
          };
          expect(await client.request(message)).toBe(response);
          expect(local).toHaveBeenLastCalledWith(message, expect.anything());
        }
        expect(local).toHaveBeenCalledTimes(3);
        expect(open).not.toHaveBeenCalled();
        expect(peer.request).not.toHaveBeenCalled();
        expect(factory.document).not.toHaveBeenCalled();
      } finally {
        client.dispose();
      }
    },
  );
});

describe("BridgeProvider cloud Design routing", () => {
  it("sends a cloud checkout's Design request to its VM's direct Design engine, never a relay peer", async () => {
    const peer = fakePeer(cloud);
    const open = vi.fn(async () => peer.peer);
    const factory = providerRouting(open);
    const client = new WorkspaceRuntimeClient(factory.routing);
    const key = cloudWorkspaceKey(cloud);
    try {
      const message = { type: "WORKSPACE_REQUEST" as const, op: "design.snapshot", params: { workspaceId: key } };
      await expect(client.request(message)).resolves.toMatchObject({ op: "design.snapshot", result: { snapshot: null } });
      expect(factory.designEngine.request).toHaveBeenCalledWith(message, expect.anything());
      expect(client.supportsEngineCapability("design.source.write", key)).toBe(true);
      expect(client.supportsEngineCapability("design.history.undo", key)).toBe(false);
      expect(factory.designEngine.capabilities).toHaveBeenCalledWith(key);
      expect(open).not.toHaveBeenCalled();
      expect(peer.request).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });
});

describe("BridgeProvider cloud connection capacity", () => {
  it.each(["selected", "busy", "waking"])("protects the %s workspace and releases it after that work ends", async reason => {
    const target = (index: number): CloudWorkspaceTarget => ({ organizationId,
      workspaceId: `${String(index).padStart(8, "0")}-2222-4222-8222-222222222222` });
    const peers = new Map<string, ReturnType<typeof fakePeer>>();
    const factory = providerRouting(async target => {
      const peer = fakePeer(target);
      peers.set(cloudWorkspaceKey(target), peer);
      return peer.peer;
    });
    if (reason === "selected") factory.selection.folder = cloudWorkspaceKey(target(1));
    if (reason === "waking") factory.wake.target = target(1);
    const document = factory.document.getMockImplementation()!;
    let busy = reason === "busy";
    factory.document.mockImplementation(scope => ({ ...document(scope),
      status: busy && cloudWorkspaceKey(scope) === cloudWorkspaceKey(target(1)) ? "busy" : "ready" }));
    const client = new WorkspaceRuntimeClient(factory.routing);
    try {
      for (let index = 1; index <= 17; index++) await client.openWorkspace(target(index));
      expect(peers.get(cloudWorkspaceKey(target(1)))!.peer.release).not.toHaveBeenCalled();
      expect(peers.get(cloudWorkspaceKey(target(2)))!.peer.release).toHaveBeenCalledOnce();
      factory.selection.folder = null;
      factory.wake.target = null;
      busy = false;
      await client.openWorkspace(target(18));
      expect(peers.get(cloudWorkspaceKey(target(1)))!.peer.release).toHaveBeenCalledOnce();
    } finally { client.dispose(); }
  });

  it("protects only the exact cloud key when another owner has the same workspace ID", () => {
    const factory = providerRouting(vi.fn());
    factory.selection.folder = cloudWorkspaceKey(cloud);
    expect(factory.routing.liveWork?.(cloud)).toBe(true);
    expect(factory.routing.liveWork?.({ ...cloud, organizationId: "33333333-3333-4333-8333-333333333333" })).toBe(false);
    factory.selection.folder = "/local/repository/worktree";
    expect(factory.routing.liveWork?.(cloud)).toBe(false);
  });
});
