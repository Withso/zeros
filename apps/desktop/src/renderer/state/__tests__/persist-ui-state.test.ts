// Boot-state persistence — validation of the per-workspace active-chat map so a
// corrupt / legacy localStorage blob can never seed a bad folder→chat mapping
// (or crash boot). The map is restored on launch and feeds the workspace-switch
// handlers, so a malformed entry must degrade to "no memory", not throw.
import { describe, it, expect, beforeEach } from "vitest";

import { _resetPersistUiStateForTests, loadPersistedUiState, schedulePersistUiState } from "../persist-ui-state";
import type { WorkspaceState } from "../store";

const KEY = "zeros:ui-state:v1";

// The node test env has no DOM — install a tiny Map-backed localStorage before
// each test (loadPersistedUiState reads localStorage.getItem).
beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  };
});

describe("loadPersistedUiState — activeChatByFolder", () => {
  it("restores the active chat in the same atomic workspace snapshot", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        activePage: "workspace",
        activeChatId: "chat-a",
        lastWorkspaceFolder: "/wt-a",
        activeChatByFolder: { "/wt-a": "chat-a" },
      }),
    );
    expect(loadPersistedUiState()).toMatchObject({
      activePage: "workspace",
      activeChatId: "chat-a",
      lastWorkspaceFolder: "/wt-a",
      activeChatByFolder: { "/wt-a": "chat-a" },
    });
  });

  it("degrades a malformed active chat id without losing its workspace", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activeChatId: 42, lastWorkspaceFolder: "/wt-a" }),
    );
    expect(loadPersistedUiState()).toMatchObject({
      activeChatId: null,
      lastWorkspaceFolder: "/wt-a",
    });
  });

  it("round-trips a valid folder→chat map", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activeChatByFolder: { "/wt-a": "c1", "/wt-b": "c2" } }),
    );
    expect(loadPersistedUiState().activeChatByFolder).toEqual({
      "/wt-a": "c1",
      "/wt-b": "c2",
    });
  });

  it.each(["activeChatByFolder", "lastWorkspaceByRepoRoot"] as const)(
    "restores special keys in %s as own data properties",
    (field) => {
      const entries = [
        ["__proto__", "saved-prototype-name"],
        ["constructor", "saved-constructor-name"],
        ["toString", "saved-method-name"],
        ["/repo/workspace", "saved-workspace"],
      ];
      localStorage.setItem(
        KEY,
        JSON.stringify({ [field]: Object.fromEntries(entries) }),
      );

      const restored = loadPersistedUiState()[field]!;
      expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
      for (const [key, value] of entries) {
        expect(Object.hasOwn(restored, key)).toBe(true);
        expect(restored[key]).toBe(value);
      }
      expect(JSON.stringify(restored)).toBe(
        JSON.stringify(Object.fromEntries(entries)),
      );
    },
  );

  it("drops entries whose value isn't a non-empty string", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        activeChatByFolder: {
          "/wt-a": "c1",
          "/wt-b": 42,
          "/wt-c": "",
          "/wt-d": null,
        },
      }),
    );
    expect(loadPersistedUiState().activeChatByFolder).toEqual({
      "/wt-a": "c1",
    });
  });

  it("falls back to an empty map when the blob is an array, not an object", () => {
    localStorage.setItem(KEY, JSON.stringify({ activeChatByFolder: ["c1"] }));
    expect(loadPersistedUiState().activeChatByFolder).toEqual({});
  });

  it("omits the field when absent, leaving sibling fields intact", () => {
    localStorage.setItem(KEY, JSON.stringify({ lastWorkspaceFolder: "/wt-a" }));
    const out = loadPersistedUiState();
    expect(out.activeChatByFolder).toBeUndefined();
    expect(out.lastWorkspaceFolder).toBe("/wt-a");
  });

  it("survives a completely corrupt blob", () => {
    localStorage.setItem(KEY, "}{not json");
    expect(() => loadPersistedUiState()).not.toThrow();
    expect(loadPersistedUiState()).toEqual({});
  });
});

describe("loadPersistedUiState — repo page (activePage + activeRepoId pair)", () => {
  it("round-trips a repo page with its target id", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activePage: "repo", activeRepoId: "proj_abc" }),
    );
    const out = loadPersistedUiState();
    expect(out.activePage).toBe("repo");
    expect(out.activeRepoId).toBe("proj_abc");
  });

  it("degrades a repo page WITHOUT an id to the Dashboard", () => {
    localStorage.setItem(KEY, JSON.stringify({ activePage: "repo" }));
    expect(loadPersistedUiState().activePage).toBe("dashboard");
  });

  it("degrades a repo page with a non-string id to the Dashboard", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activePage: "repo", activeRepoId: 42 }),
    );
    const out = loadPersistedUiState();
    expect(out.activePage).toBe("dashboard");
    expect(out.activeRepoId).toBeNull();
  });

  it("keeps a non-repo page even when a stale repo id is present", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activePage: "dashboard", activeRepoId: "proj_abc" }),
    );
    const out = loadPersistedUiState();
    expect(out.activePage).toBe("dashboard");
    expect(out.activeRepoId).toBe("proj_abc");
  });

  it("round-trips the Customize page as both the active page and the Home memory", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activePage: "customize", lastHomePage: "customize" }),
    );
    const out = loadPersistedUiState();
    expect(out.activePage).toBe("customize");
    expect(out.lastHomePage).toBe("customize");
  });
});

describe("loadPersistedUiState — scoped navigation", () => {
  it("restores the top-bar workspace filter and rejects malformed values", () => {
    for (const workspaceListFilter of [
      "grouped",
      "ungrouped",
      "active",
      "repo:project-a",
    ]) {
      localStorage.setItem(KEY, JSON.stringify({ workspaceListFilter }));
      expect(loadPersistedUiState().workspaceListFilter).toBe(
        workspaceListFilter,
      );
    }

    localStorage.setItem(KEY, JSON.stringify({ workspaceListFilter: "repo:" }));
    expect(loadPersistedUiState().workspaceListFilter).toBe("grouped");
  });

  it("validates the bounded workspace activity clock independently", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        workspaceActivityByFolder: {
          "/wt-a": 10,
          "/wt-b": -1,
          "/wt-c": "20",
          "": 30,
        },
      }),
    );

    expect(loadPersistedUiState().workspaceActivityByFolder).toEqual({
      "/wt-a": 10,
    });
  });

  it("restores Create with its project target without replacing Home memory", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        activePage: "create",
        createWorkspaceProjectId: "project-b",
        lastHomePage: "repo",
        activeRepoId: "project-a",
      }),
    );
    expect(loadPersistedUiState()).toMatchObject({
      activePage: "create",
      createWorkspaceProjectId: "project-b",
      lastHomePage: "repo",
      activeRepoId: "project-a",
    });
  });

  it("restores Home, per-repo workspace, and per-repo hub view independently", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        activePage: "workspace",
        lastHomePage: "repo",
        activeRepoId: "project-a",
        lastWorkspaceByRepoRoot: {
          "/repo-a": "/repo-a/wt-one",
          "/repo-b": "/repo-b/wt-two",
        },
        repoPageViewByProject: {
          "project-a": "git",
          "project-b": "paths",
        },
      }),
    );

    expect(loadPersistedUiState()).toMatchObject({
      lastHomePage: "repo",
      activeRepoId: "project-a",
      lastWorkspaceByRepoRoot: {
        "/repo-a": "/repo-a/wt-one",
        "/repo-b": "/repo-b/wt-two",
      },
      repoPageViewByProject: {
        "project-a": "git",
        "project-b": "paths",
      },
    });
  });

  it("round-trips every repo view the tab strip can select", () => {
    // The read-back allowlist is a separate list from the RepoPageView union,
    // so a new tab that compiles can still be dropped here — and the symptom
    // is only visible after an app restart, when it silently reverts to
    // Workspaces.
    const views = [
      "workspaces",
      "environment",
      "git",
      "actions",
      "files",
      "paths",
    ] as const;
    localStorage.setItem(
      KEY,
      JSON.stringify({
        repoPageViewByProject: Object.fromEntries(
          views.map((v, i) => [`project-${i}`, v]),
        ),
      }),
    );
    expect(loadPersistedUiState().repoPageViewByProject).toEqual(
      Object.fromEntries(views.map((v, i) => [`project-${i}`, v])),
    );
  });

  it("drops malformed scoped entries and invalid repo views", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        lastWorkspaceByRepoRoot: {
          "/repo-a": "/repo-a/wt-one",
          "/repo-b": 42,
        },
        repoPageViewByProject: {
          "project-a": "checks",
          "project-b": "environment",
          "project-c": null,
        },
      }),
    );

    const out = loadPersistedUiState();
    expect(out.lastWorkspaceByRepoRoot).toEqual({
      "/repo-a": "/repo-a/wt-one",
    });
    expect(out.repoPageViewByProject).toEqual({
      "project-b": "environment",
    });
  });

  it.each(["design", "design-preferences"])(
    "migrates retired repository Design destination %s within each owner",
    (view) => {
      localStorage.setItem(
        KEY,
        JSON.stringify({
          activePage: "repo",
          activeRepoId: "cloud-project",
          repoPageViewByProject: {
            "local-project": view,
            "organization-local-project": view,
            "cloud-project": view,
            "unchanged-project": "files",
          },
          repoPageViewByModeByProject: {
            "local-project": { code: "git", design: view },
            "organization-local-project": { code: "paths", design: view },
            "cloud-project": { code: "design", design: view },
            "unchanged-project": { code: "git", design: view },
          },
        }),
      );

      const restored = loadPersistedUiState();
      expect(restored).toMatchObject({
        activePage: "repo",
        activeRepoId: "cloud-project",
        repoPageViewByProject: {
          "local-project": "git",
          "organization-local-project": "paths",
          "cloud-project": "environment",
          "unchanged-project": "files",
        },
      });
      expect(restored).not.toHaveProperty("repoPageViewByModeByProject");
    },
  );

  it.each([
    undefined,
    null,
    [],
    { project: null },
    { project: ["git"] },
    { project: { code: "unknown" } },
  ])(
    "falls back from retired repository Design tabs with malformed mode memory %j",
    (modeMemory) => {
      localStorage.setItem(
        KEY,
        JSON.stringify({
          repoPageViewByProject: { project: "design" },
          repoPageViewByModeByProject: modeMemory,
        }),
      );
      expect(loadPersistedUiState().repoPageViewByProject).toEqual({
        project: "environment",
      });
    },
  );

  it.each(["design", "design-preferences"])(
    "migrates retired repository Design global selection %s",
    (view) => {
      localStorage.setItem(
        KEY,
        JSON.stringify({ activePage: "repo", activeRepoId: "project-a" }),
      );
      localStorage.setItem("zeros-repo-page:view", JSON.stringify(view));
      expect(loadPersistedUiState().repoPageViewByProject).toEqual({
        "project-a": "environment",
      });
    },
  );

  it("bounds migrated repository tabs to the newest 128 owners", () => {
    const owners = Array.from(
      { length: 140 },
      (_, index) => `project-${index}`,
    );
    localStorage.setItem(
      KEY,
      JSON.stringify({
        repoPageViewByProject: Object.fromEntries(
          owners.map((id) => [id, "design-preferences"]),
        ),
        repoPageViewByModeByProject: Object.fromEntries(
          owners.map((id) => [
            id,
            { code: "git", design: "design-preferences" },
          ]),
        ),
      }),
    );
    const restored = loadPersistedUiState().repoPageViewByProject!;
    expect(Object.keys(restored)).toHaveLength(128);
    expect(restored["project-0"]).toBeUndefined();
    expect(restored["project-139"]).toBe("git");
  });

  it("attributes the former global repo view to the active repo on upgrade", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activePage: "repo", activeRepoId: "project-a" }),
    );
    localStorage.setItem("zeros-repo-page:view", JSON.stringify("git"));

    expect(loadPersistedUiState().repoPageViewByProject).toEqual({
      "project-a": "git",
    });
  });

  it.each(["__proto__", "constructor", "toString"])(
    "migrates the legacy view for %s as an own data property",
    (projectId) => {
      localStorage.setItem(
        KEY,
        JSON.stringify({ activePage: "repo", activeRepoId: projectId }),
      );
      localStorage.setItem("zeros-repo-page:view", JSON.stringify("git"));

      const restored = loadPersistedUiState().repoPageViewByProject!;
      expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
      expect(Object.keys(restored)).toEqual([projectId]);
      expect(Object.hasOwn(restored, projectId)).toBe(true);
      expect(restored[projectId]).toBe("git");
    },
  );

  it("bounds scoped maps to their newest 128 entries", () => {
    const entries = Object.fromEntries(
      Array.from({ length: 140 }, (_, index) => [
        `/repo-${index}`,
        `/repo-${index}/worktree`,
      ]),
    );
    localStorage.setItem(
      KEY,
      JSON.stringify({ lastWorkspaceByRepoRoot: entries }),
    );

    const restored = loadPersistedUiState().lastWorkspaceByRepoRoot!;
    expect(Object.keys(restored)).toHaveLength(128);
    expect(restored["/repo-0"]).toBeUndefined();
    expect(restored["/repo-139"]).toBe("/repo-139/worktree");
  });

  it("degrades a remembered repo Home destination without a repo id", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activePage: "workspace", lastHomePage: "repo" }),
    );
    expect(loadPersistedUiState().lastHomePage).toBe("dashboard");
  });
});

describe("remote destinations", () => {
  const host = "00000000-0000-4000-8000-000000000001";
  const ws = "00000000-0000-4000-8000-000000000002";
  const remoteFolder = `remote://${host}/${ws}`;
  const remoteChat = `remote:${host}:${ws}:chat-1`;

  it("never restores a remote folder or chat as the Local workspace route", () => {
    localStorage.setItem(KEY, JSON.stringify({
      activePage: "workspace",
      activeChatId: remoteChat,
      newAgentFolder: "remote:malformed",
      lastWorkspaceFolder: remoteFolder,
      lastWorkspaceByRepoRoot: { "/repo": remoteFolder, "/web": "/web-wt" },
      activeChatByFolder: { [remoteFolder]: "chat-1", "/web-wt": remoteChat, "/api": "chat-2" },
      workspaceActivityByFolder: { [remoteFolder]: 5, "/api": 6 },
      currentRepositoryByWorkspace: { [remoteFolder]: "acme/web" },
    }));
    expect(loadPersistedUiState()).toMatchObject({
      activeChatId: null,
      newAgentFolder: null,
      lastWorkspaceFolder: null,
      lastWorkspaceByRepoRoot: { "/web": "/web-wt" },
      activeChatByFolder: { "/api": "chat-2" },
      workspaceActivityByFolder: { "/api": 6 },
      currentRepositoryByWorkspace: {},
    });
  });

  it("never writes a remote folder or chat into the snapshot", () => {
    const g = globalThis as Record<string, unknown>;
    g.window = { setTimeout: (fn: () => void) => { fn(); return 1; }, clearTimeout: () => {}, addEventListener: () => {} };
    try {
      _resetPersistUiStateForTests();
      schedulePersistUiState({
        activePage: "workspace", workspaceListFilter: "all", workspaceActivityByFolder: { [remoteFolder]: 1, "/a": 2 },
        createWorkspaceProjectId: null, activeChatId: remoteChat, lastHomePage: "dashboard", activeRepoId: null,
        repoPageViewByProject: {}, currentRepositoryByWorkspace: {}, newAgentFolder: null,
        lastWorkspaceFolder: remoteFolder, lastWorkspaceByRepoRoot: {}, activeChatByFolder: { [remoteFolder]: "c", "/a": "d" },
      } as unknown as WorkspaceState);
      const written = JSON.parse(localStorage.getItem(KEY) ?? "{}");
      expect(written).toMatchObject({
        activeChatId: null, lastWorkspaceFolder: null,
        activeChatByFolder: { "/a": "d" }, workspaceActivityByFolder: { "/a": 2 },
      });
      expect(JSON.stringify(written)).not.toContain("remote:");
    } finally {
      _resetPersistUiStateForTests();
      delete g.window;
    }
  });
});
