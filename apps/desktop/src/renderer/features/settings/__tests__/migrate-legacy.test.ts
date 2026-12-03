import { afterEach, expect, it, vi } from "vitest";
import { bridgeSettingsMigrateLegacy } from "../../../platform/bridge/workspace-bridge";
import { RuntimeClient } from "../../../platform/bridge/ws-client";
import { getSetting, setSetting } from "../../../platform/settings";
import { ensureSettingsTomlMigrated } from "../migrate-legacy";

vi.mock("../../../state/projects-store", () => ({
  loadProjects: () => [{ id: "repo", repoRoot: "/fixture/repo" }],
}));

vi.mock("../../../platform/bridge/workspace-bridge", () => ({
  bridgeSettingsMigrateLegacy: vi.fn().mockResolvedValue({ warnings: [] }),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  {
    name: "skips a repository that saved only Workspaces path",
    savedSettings: { workspacesPath: "/old/worktrees" },
    repos: [],
  },
  {
    name: "preserves a saved base branch and drops Workspaces path",
    savedSettings: { workspacesPath: "/old/worktrees", baseBranch: "release" },
    repos: [
      {
        repoRoot: "/fixture/repo",
        settings: { baseBranch: "release", scripts: [] },
      },
    ],
  },
])("$name and marks settings migrated", async ({ savedSettings, repos }) => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  setSetting("repo-settings:repo", savedSettings);
  const bridge = new RuntimeClient();
  expect(getSetting("settings:toml-migrated", false)).toBe(false);

  await ensureSettingsTomlMigrated(bridge);

  expect(bridgeSettingsMigrateLegacy).toHaveBeenCalledOnce();
  expect(bridgeSettingsMigrateLegacy).toHaveBeenCalledWith(
    bridge,
    expect.objectContaining({ repos }),
  );
  expect(getSetting("settings:toml-migrated", false)).toBe(true);
});
