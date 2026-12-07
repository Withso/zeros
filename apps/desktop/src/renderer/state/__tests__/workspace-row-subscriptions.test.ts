// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setActiveBridge } from "@/renderer/platform/bridge/active-bridge";
import { WorkspaceRuntimeClient } from "@/renderer/platform/bridge/workspace-runtime-client";
import { RuntimeClient } from "@/renderer/platform/bridge/ws-client";
import type { Workspace } from "@/renderer/platform/git";
import {
  notifyWorkspacesChanged,
  useArchivedWorkspaceRows,
  useWorkspaceRowsFor,
} from "../use-projects";

vi.mock("@/renderer/platform/bridge/use-bridge", async (original) => ({
  ...await original<typeof import("@/renderer/platform/bridge/use-bridge")>(),
  useBridgeStatus: () => "connected",
}));

// The shell resolves its active workspace from these rows. Every background
// revalidation publishes refreshing/updatedAt transitions; a row consumer must
// re-render only when the confirmed rows change, or each revalidation repaints
// the whole shell.
const repoSlug = "row-subscription-repo";
const row = (id: string): Workspace => ({ id, repoSlug, path: `/${id}`, archivedAt: null }) as Workspace;

let root: Root;
let host: HTMLDivElement;
let bridge: WorkspaceRuntimeClient;
let rows: Workspace[];
let renders = 0;
let seen: { live: ReturnType<typeof useWorkspaceRowsFor>; archived: ReturnType<typeof useArchivedWorkspaceRows> };

function Probe() {
  const live = useWorkspaceRowsFor(repoSlug);
  const archived = useArchivedWorkspaceRows();
  renders += 1;
  seen = { live, archived };
  return null;
}

const settle = () => act(async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  rows = [row("first")];
  renders = 0;
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async () => ({
    type: "WORKSPACE_RESPONSE",
    result: { workspaces: rows },
  }) as never);
  bridge = new WorkspaceRuntimeClient({ open: vi.fn(), workspaces: () => [] });
  (bridge as unknown as { setStatus: (status: string) => void }).setStatus("connected");
  setActiveBridge(bridge);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setActiveBridge(null);
  bridge.dispose();
  vi.restoreAllMocks();
});

it("does not re-render row consumers for a revalidation that confirms the same rows", async () => {
  await act(async () => root.render(createElement(Probe)));
  await settle();
  expect(seen.live).toMatchObject({ resolved: true, workspaces: [row("first")] });
  expect(seen.archived.resolved).toBe(true);
  const request = vi.mocked(RuntimeClient.prototype.request);
  const reads = request.mock.calls.length;
  const before = renders;

  notifyWorkspacesChanged("*");
  await settle();
  notifyWorkspacesChanged(repoSlug);
  await settle();

  expect(request.mock.calls.length).toBeGreaterThan(reads);
  expect(renders).toBe(before);

  rows = [row("first"), row("second")];
  notifyWorkspacesChanged("*");
  await settle();
  expect(seen.live.workspaces.map((workspace) => workspace.id)).toEqual(["first", "second"]);
  expect(renders).toBeGreaterThan(before);
});

it("retries a failed cold archive read for a rows-only reader", async () => {
  const request = vi.mocked(RuntimeClient.prototype.request);
  request.mockRejectedValueOnce(new Error("archive list temporarily unavailable"));
  let archived: ReturnType<typeof useArchivedWorkspaceRows> | null = null;
  function ColdProbe() {
    archived = useArchivedWorkspaceRows("cold-archive-repo");
    return null;
  }
  await act(async () => root.render(createElement(ColdProbe)));
  await settle();
  expect(archived).toMatchObject({ resolved: false });
  await vi.waitFor(async () => {
    await settle();
    expect(archived).toMatchObject({ resolved: true, workspaces: [row("first")] });
  }, { timeout: 4_000, interval: 100 });
});

it("does not re-render a rows-only reader when invalidations repeat during a cold archive read", async () => {
  const request = vi.mocked(RuntimeClient.prototype.request);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  request.mockImplementation(async () => {
    await held;
    return { type: "WORKSPACE_RESPONSE", result: { workspaces: rows } } as never;
  });
  let archived: ReturnType<typeof useArchivedWorkspaceRows> | null = null;
  let coldRenders = 0;
  function ColdProbe() {
    archived = useArchivedWorkspaceRows("held-archive-repo");
    coldRenders += 1;
    return null;
  }
  await act(async () => root.render(createElement(ColdProbe)));
  await settle();
  const before = coldRenders;
  for (let i = 0; i < 3; i += 1) {
    notifyWorkspacesChanged("*");
    await settle();
  }
  expect(archived).toMatchObject({ resolved: false });
  expect(coldRenders).toBe(before);
  release();
  await settle();
  expect(archived).toMatchObject({ resolved: true, workspaces: [row("first")] });
});
