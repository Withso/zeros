import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import type { DesignCatalogRead } from "@zeros/protocol/design-catalog";
import type { DesignWorkspaceSnapshotWire } from "../../../platform/bridge/design-bridge";
const active = vi.hoisted(() => ({ bridge: null as RuntimeClient | null }));
vi.mock("../../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => active.bridge }));
import { readDesignNavigation } from "../state/design-workspace-preparation";

afterEach(() => { active.bridge = null; });
function fixture(organizationId: string | null = null, workspaceId = "local", placement: "local" | "cloud" = "local") {
  const owner = { workspaceId, directoryId: "design_test", organizationId, placement };
  const page = { id: "page", title: "Page", folder: "page", frameFiles: ["page/f0.html"], frameIds: ["f0"] };
  const snapshot: DesignWorkspaceSnapshotWire = { directoryId: owner.directoryId, protocolCapability: null, pages: [page],
    frames: [], tokens: [], assets: [], tokenSourceVersion: "tokens", lint: { workspacePath: "/local", checkedFiles: [], violations: [], healedOids: 0 } };
  const bootstrap = { owner, snapshot, catalogRevision: "a".repeat(64) };
  const catalog = (intent: number) => ({ kind: "design-catalog", version: 1, status: "ready", owner, intent, binding: "b".repeat(64),
    revision: bootstrap.catalogRevision, pages: [{ id: page.id, title: page.title, folder: page.folder, count: 1 }],
    total: 1, offset: 0, coverage: "complete", nextCursor: null, frames: [{ id: "f0", pageId: "page", source: "page/f0.html", title: "Frame",
      kind: "html", x: 0, y: 0, width: 100, height: 100, z: 0, order: 0, preparation: "unprepared" }] });
  const request = vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: bootstrap }));
  const requestConnected = vi.fn(async ({ params }: { params: DesignCatalogRead }) => ({ type: "WORKSPACE_RESPONSE", op: "design.catalog.read", result: catalog(params.intent) }));
  let status!: (value: string) => void;
  active.bridge = { supportsEngineCapability: () => true, request, requestConnected,
    onStatusChange: (listener: typeof status) => { status = listener; return vi.fn(); } } as unknown as RuntimeClient;
  return { request, requestConnected, bootstrap, snapshot, catalog, status: (value: string) => status(value) };
}
it.each([null, "organization-local"])("opens metadata for owner %s without source generations", async (organizationId) => {
  const f = fixture(organizationId);
  const result = await readDesignNavigation("local");
  expect(result?.frames).toEqual([]);
  expect(result?.preparation?.descriptions).toMatchObject([{ file: "page/f0.html", preparation: "unprepared" }]);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.requestConnected).toHaveBeenCalledTimes(1);
});
it.each(["cloud://org/workspace", "cloud://org/workspace/api"])("opens the page list of cloud checkout %s from its own machine", async (key) => {
  const f = fixture("org", key, "cloud");
  const result = await readDesignNavigation(key);
  expect(result?.preparation?.descriptions).toMatchObject([{ file: "page/f0.html", preparation: "unprepared" }]);
  expect(f.requestConnected).toHaveBeenCalledTimes(1);
});
it.each([["cloud://org/workspace", "local"], ["local", "cloud"]] as const)("refuses for %s an answer that names a %s owner", async (key, placement) => {
  const f = fixture("org", key, placement);
  await expect(readDesignNavigation(key)).rejects.toThrow(/Invalid Design navigation/);
  expect(f.requestConnected).not.toHaveBeenCalled();
});
it("revalidates same-revision source authority and keeps only same-owner cover pixels", async () => {
  const f = fixture();
  const previous = { ...f.snapshot, frames: [{ file: "page/f0.html", frameId: "f0", pageId: "page", title: "Old", x: 0, y: 0,
    width: 100, height: 100, z: 0, sourceVersion: "c".repeat(24), nodeCount: 1, modifiedAt: 0 }] };
  const result = await readDesignNavigation("local", previous);
  expect(result?.frames[0]).toBe(previous.frames[0]);
  expect(result?.preparation?.current).toEqual([]);
  expect((await readDesignNavigation("local", { ...previous, directoryId: "design_other" }))?.frames).toEqual([]);
});
it("retries incoherent bootstrap/catalog metadata once without falling back to an aggregate scan", async () => {
  const f = fixture();
  f.requestConnected.mockImplementation(async ({ params }) => ({ type: "WORKSPACE_RESPONSE", op: "design.catalog.read", result: { ...f.catalog(params.intent), revision: "c".repeat(64) } }));
  await expect(readDesignNavigation("local")).rejects.toThrow(/changed/);
  expect(f.request).toHaveBeenCalledTimes(2);
  expect(f.requestConnected).toHaveBeenCalledTimes(2);
});
it("allows legacy/unsettled fallback, but transport loss never authorizes it", async () => {
  const f = fixture();
  f.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: { unavailable: "unsupported-layout" } } as never);
  expect(await readDesignNavigation("local")).toBeNull();
  f.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: { unavailable: "unsettled" } } as never);
  expect(await readDesignNavigation("local")).toBeNull();
  f.request.mockRejectedValueOnce(new Error("disconnected"));
  await expect(readDesignNavigation("local")).rejects.toThrow(/disconnected/);
  expect(f.requestConnected).not.toHaveBeenCalled();
});
it("rejects a retired connection, and reads a cloud checkout's navigation only from a VM that negotiates preparation", async () => {
  const f = fixture();
  f.request.mockImplementationOnce(async () => { f.status("disconnected"); return { type: "WORKSPACE_RESPONSE", result: f.bootstrap }; });
  await expect(readDesignNavigation("local")).rejects.toThrow();
  expect(f.requestConnected).not.toHaveBeenCalled();
  f.request.mockClear();
  // The VM's Design socket lists what the cloud checkout's engine negotiates.
  (active.bridge as unknown as { supportsEngineCapability: (capability: string) => boolean }).supportsEngineCapability = () => false;
  expect(await readDesignNavigation("cloud://org/workspace")).toBeNull();
  expect(f.request).not.toHaveBeenCalled();
});

it("refuses incoherent page membership even when a peer repeats the same revision", async () => {
  const f = fixture();
  f.bootstrap.snapshot.pages![0]!.frameFiles = ["page/other.html"];
  await expect(readDesignNavigation("local")).rejects.toThrow(/membership/);
});

it("requests and keeps page hashes only from engines that negotiate page-scoped acknowledgements", async () => {
  const f = fixture();
  const hashes = { page: "d".repeat(32) };
  Object.assign(f.bootstrap, { pageHashes: hashes });
  expect((await readDesignNavigation("local"))?.preparation?.pageHashes).toEqual(hashes);
  expect((f.request.mock.calls[0] as unknown as [{ params: Record<string, unknown> }])[0].params.pageHashes).toBe(true);
  for (const unusable of [{ other: "d".repeat(32) }, { page: "short" }, {}]) {
    Object.assign(f.bootstrap, { pageHashes: unusable });
    expect((await readDesignNavigation("local"))?.preparation).not.toHaveProperty("pageHashes");
  }
  f.request.mockClear();
  (active.bridge as unknown as { supportsEngineCapability: (capability: string) => boolean }).supportsEngineCapability =
    (capability) => capability !== "design.page-scoped-mutations.v1";
  Object.assign(f.bootstrap, { pageHashes: hashes });
  expect((await readDesignNavigation("local"))?.preparation).not.toHaveProperty("pageHashes");
  expect((f.request.mock.calls[0] as unknown as [{ params: Record<string, unknown> }])[0].params).not.toHaveProperty("pageHashes");
});

it("reuses a same-owner catalog at an unchanged revision instead of reading every batch again", async () => {
  const f = fixture();
  const first = (await readDesignNavigation("local"))!;
  expect(f.requestConnected).toHaveBeenCalledTimes(1);
  const again = await readDesignNavigation("local", first);
  expect(f.requestConnected).toHaveBeenCalledTimes(1);
  expect(again?.preparation?.descriptions).toBe(first.preparation!.descriptions);
  expect(again?.preparation?.current).toEqual([]);
  expect(again!.preparation!.epoch).toBeGreaterThan(first.preparation!.epoch);
  for (const previous of [
    { ...first, preparation: { ...first.preparation!, revision: "e".repeat(64) } },
    { ...first, preparation: { ...first.preparation!, stalePages: ["page"] } },
    { ...first, preparation: { ...first.preparation!, descriptions: [] } },
    { ...first, directoryId: "design_other" },
    { ...first, protocolCapability: "another-engine" },
  ]) {
    f.requestConnected.mockClear();
    expect((await readDesignNavigation("local", previous))?.preparation?.descriptions).toEqual(first.preparation!.descriptions);
    expect(f.requestConnected).toHaveBeenCalledTimes(1);
  }
});
