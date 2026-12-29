import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Workspace } from "../../platform/git";
import {
  archivedWorkspacePersistenceLimits,
  forgetPersistedWorkspaceList,
  loadPersistedArchivedWorkspaces,
  persistArchivedWorkspaces,
  loadPersistedWorkspaceLists,
  persistWorkspaceList,
  sanitizePersistedWorkspace,
  workspaceListPersistenceLimits,
} from "../workspace-list-persistence";

function installStorage(): void {
  const values = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
}

function workspace(repoSlug: string, id = "workspace-1"): Workspace {
  return {
    id,
    repoSlug,
    repoRoot: `/repos/${repoSlug}`,
    branch: `branch-${id}`,
    baseBranch: "main",
    path: `/workspaces/${repoSlug}/${id}`,
    status: "in-progress",
    createdAt: 100,
    archivedAt: null,
    stashRef: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: 200,
    setupState: "passed",
    present: true,
  };
}

beforeEach(installStorage);

describe("workspace-list persistence", () => {
  it("restores a pull request's title so a cold launch shows it before the engine answers", () => {
    const titled = { ...workspace("owner/repo"), prNumber: 7, prState: "ready" as const, prUrl: "https://github.com/owner/repo/pull/7", prTitle: "Fix login" };
    persistWorkspaceList("owner/repo", [titled]);
    expect(loadPersistedWorkspaceLists().get("owner/repo")).toEqual([titled]);
    expect(sanitizePersistedWorkspace({ ...titled, prTitle: 7 } as unknown as Workspace, "owner/repo")).toBeNull();
  });
  it("keeps cloud rows out of the account-independent local workspace mirror", () => {
    const local = workspace("owner/repo");
    persistWorkspaceList("owner/repo", [local, { ...local, id: "cloud-row", placement: "cloud", path: "cloud://another-account" }]);
    expect(loadPersistedWorkspaceLists().get("owner/repo")).toEqual([local]);
  });
  it("never saves or restores a remote host's row, whatever placement it claims", () => {
    const local = workspace("owner/repo");
    const remote = (patch: Partial<Workspace> | Record<string, unknown>) => ({ ...local, id: "remote-row", ...patch }) as Workspace;
    const remoteRows = [
      remote({ path: "remote://host-1/ws-1" }),
      remote({ path: "remote://host-1/ws-1", placement: "local" }),
      remote({ repoRoot: "remote://host-1/ws-1" }),
      remote({ id: "remote:host-1:ws-1:w" }),
      remote({ parentWorkspaceId: "remote:bad" }),
      remote({ placement: "remote" }),
    ];
    for (const row of remoteRows) {
      expect(sanitizePersistedWorkspace(row, "owner/repo")).toBeNull();
      persistWorkspaceList("owner/repo", [local, row]);
      expect(loadPersistedWorkspaceLists().get("owner/repo")).toEqual([local]);
    }
    persistWorkspaceList("remote://host-1/ws-1", []);
    persistArchivedWorkspaces([{ ...local, archivedAt: 1 }, { ...remoteRows[1], archivedAt: 1 }]);
    expect(localStorage.getItem("zeros-workspace-lists:v1")).not.toMatch(/remote/);
    expect(localStorage.getItem("zeros-workspace-archives:v1")).not.toMatch(/remote/);
    expect(loadPersistedArchivedWorkspaces()).toEqual([{ ...local, archivedAt: 1 }]);

    localStorage.setItem("zeros-workspace-lists:v1", JSON.stringify({ version: 1, entries: [
      { repoSlug: "owner/repo", savedAt: 1, rows: [local] },
      { repoSlug: "remote://host-1/ws-1", savedAt: 1, rows: [] },
      { repoSlug: "owner/mixed", savedAt: 1, rows: [workspace("owner/mixed"), { ...workspace("owner/mixed", "w2"), path: "remote://host-1/ws-1" }] },
    ] }));
    expect([...loadPersistedWorkspaceLists()]).toEqual([["owner/repo", [local]]]);
    localStorage.setItem("zeros-workspace-archives:v1", JSON.stringify({ version: 1, rows: [{ ...remoteRows[0], archivedAt: 1 }] }));
    expect(loadPersistedArchivedWorkspaces()).toBeNull();
  });

  it("round-trips complete rows under their exact repository key", () => {
    const row = workspace("owner/repo");
    persistWorkspaceList("owner/repo", [row]);

    expect(loadPersistedWorkspaceLists().get("owner/repo")).toEqual([row]);
    expect(loadPersistedWorkspaceLists().get("other/repo")).toBeUndefined();
  });

  // The sidebar labels a row by its title, and an omitted title falls back to
  // the branch. Dropping it here painted every Local workspace by branch on a
  // cold launch until the engine answered, then swapped in the real name.
  it("keeps the display identity a cold launch paints from", () => {
    const titled: Workspace = {
      ...workspace("owner/repo"), kind: "design", organizationId: "org_1", placement: "local",
      number: 7, title: "Text field options update", parentWorkspaceId: "workspace-0",
    };
    const untitled: Workspace = { ...workspace("owner/repo", "workspace-2"), title: null, number: null, organizationId: null };
    persistWorkspaceList("owner/repo", [titled, untitled]);
    expect(loadPersistedWorkspaceLists().get("owner/repo")).toEqual([titled, untitled]);
  });

  it("rejects malformed display identity instead of painting it", () => {
    for (const bad of [{ title: 1 }, { kind: "slides" }, { number: "7" }, { organizationId: 3 }, { parentWorkspaceId: {} }])
      expect(sanitizePersistedWorkspace({ ...workspace("owner/repo"), ...bad }, "owner/repo")).toBeNull();
  });

  it("rejects a row whose embedded owner differs from the storage key", () => {
    expect(
      sanitizePersistedWorkspace(workspace("owner/repo"), "other/repo"),
    ).toBeNull();

    localStorage.setItem(
      "zeros-workspace-lists:v1",
      JSON.stringify({
        version: 1,
        entries: [
          {
            repoSlug: "other/repo",
            savedAt: 1,
            rows: [workspace("owner/repo")],
          },
        ],
      }),
    );
    expect(loadPersistedWorkspaceLists().size).toBe(0);
  });

  it("never replaces a complete snapshot with a truncated oversized list", () => {
    persistWorkspaceList("owner/repo", [workspace("owner/repo")]);
    const oversized = Array.from(
      { length: workspaceListPersistenceLimits.rowsPerRepository + 1 },
      (_, index) => workspace("owner/repo", `workspace-${index}`),
    );
    persistWorkspaceList("owner/repo", oversized);

    expect(loadPersistedWorkspaceLists().get("owner/repo")).toHaveLength(1);
  });

  it("bounds repository owners and evicts the oldest snapshot", () => {
    for (
      let index = 0;
      index < workspaceListPersistenceLimits.repositories + 3;
      index += 1
    ) {
      const slug = `owner/repo-${index}`;
      persistWorkspaceList(slug, [workspace(slug)]);
    }
    const restored = loadPersistedWorkspaceLists();
    expect(restored.size).toBe(workspaceListPersistenceLimits.repositories);
    expect(restored.has("owner/repo-0")).toBe(false);
    expect(
      restored.has(
        `owner/repo-${workspaceListPersistenceLimits.repositories + 2}`,
      ),
    ).toBe(true);
  });

  it("prunes a deleted repository owner", () => {
    persistWorkspaceList("owner/a", [workspace("owner/a")]);
    persistWorkspaceList("owner/b", [workspace("owner/b")]);
    forgetPersistedWorkspaceList("owner/a");

    const restored = loadPersistedWorkspaceLists();
    expect(restored.has("owner/a")).toBe(false);
    expect(restored.has("owner/b")).toBe(true);
  });
});

// The active workspace tells an archived or Local main-checkout folder apart
// only once the archive list is known. A cold launch had none, so those
// folders painted an empty workspace area until the engine answered.
describe("archived workspace persistence", () => {
  const archived = (repoSlug: string, id: string): Workspace => ({ ...workspace(repoSlug, id), archivedAt: 300 });

  it("round-trips Local archive rows across repositories and drops cloud rows", () => {
    const rows = [archived("owner/a", "one"), archived("owner/b", "two")];
    persistArchivedWorkspaces([...rows, { ...archived("owner/a", "cloud"), placement: "cloud", path: "cloud://account/ws" }]);
    expect(loadPersistedArchivedWorkspaces()).toEqual(rows);
  });

  it("saves complete lists only and clears a copy it can no longer replace", () => {
    persistArchivedWorkspaces([archived("owner/a", "one")]);
    persistArchivedWorkspaces(Array.from({ length: archivedWorkspacePersistenceLimits.rows + 1 }, (_, index) =>
      archived("owner/a", `w-${index}`)));
    expect(loadPersistedArchivedWorkspaces()).toBeNull();
  });

  it("rejects corrupt storage and rows that are not archived", () => {
    persistArchivedWorkspaces([workspace("owner/a", "live")]);
    expect(loadPersistedArchivedWorkspaces()).toBeNull();
    localStorage.setItem("zeros-workspace-archives:v1", JSON.stringify({ version: 1, rows: [{ id: 3 }] }));
    expect(loadPersistedArchivedWorkspaces()).toBeNull();
  });
});

it("a confirmed removal survives quitting before live and archive refreshes finish", async () => {
  const live = workspace("api", "ws_live");
  const archived = { ...workspace("api", "ws_archive"), archivedAt: 22, present: false };
  const sibling = { ...archived, repoRoot: "/private/api", path: "/outside", id: "ws_other" };
  persistWorkspaceList("api", [live]);
  persistArchivedWorkspaces([archived, sibling]);
  const { commitWorkspaceDeleted } = await import("../use-projects");
  vi.stubGlobal("window", { setTimeout: vi.fn() });
  try {
    commitWorkspaceDeleted(live);
    commitWorkspaceDeleted(archived);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(loadPersistedWorkspaceLists().get("api") ?? []).toEqual([]);
  expect(loadPersistedArchivedWorkspaces()).toEqual([sibling]);
});
