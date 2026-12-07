// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

import type { Workspace } from "@/renderer/platform/git";

vi.mock("@/renderer/platform/bridge/use-bridge", async (original) => ({
  ...await original<typeof import("@/renderer/platform/bridge/use-bridge")>(),
  useBridgeStatus: () => "connecting",
}));

const archived = (repoSlug: string, id: string): Workspace => ({
  id, repoSlug, repoRoot: `/repos/${repoSlug}`, branch: `branch-${id}`, baseBranch: "main",
  path: `/workspaces/${repoSlug}/${id}`, status: "done", createdAt: 100, archivedAt: 300, stashRef: null,
  prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: 200,
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  vi.resetModules();
});

// useActiveWorkspace waits for the archive rows before it resolves an archived
// folder or a Local main checkout. On a cold launch the engine is not connected
// yet; the saved rows must answer, provisionally, in the first render.
it.each(["owner/personal", "org/repo"])("resolves the saved %s archive rows before the engine connects", async (repoSlug) => {
  const persistence = await import("../workspace-list-persistence");
  persistence.persistArchivedWorkspaces([archived(repoSlug, "old")]);
  vi.resetModules();
  const { useArchivedWorkspaceRows, useArchivedWorkspaces } = await import("../use-projects");
  let rows: ReturnType<typeof useArchivedWorkspaceRows> | null = null;
  let full: ReturnType<typeof useArchivedWorkspaces> | null = null;
  function Probe() {
    rows = useArchivedWorkspaceRows();
    full = useArchivedWorkspaces();
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  expect(rows).toMatchObject({ resolved: true, workspaces: [{ id: "old", repoSlug }] });
  // Still provisional: surfaces that need a complete list keep waiting.
  expect(full).toMatchObject({ resolved: true, localComplete: false });
  act(() => root.unmount());
});

it("still waits for the engine with no saved archive", async () => {
  const { useArchivedWorkspaceRows } = await import("../use-projects");
  let rows: ReturnType<typeof useArchivedWorkspaceRows> | null = null;
  function Probe() {
    rows = useArchivedWorkspaceRows();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  expect(rows).toMatchObject({ resolved: false });
  act(() => root.unmount());
});
