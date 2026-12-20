import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeState,
  getLocalWorkspaceOwnerForPath,
  insertWorkspace,
  setStateRootForTesting,
} from "../../git/state";
import type { Workspace } from "../../git/types";
import { resolveRepoGit } from "../repo-git";
import { opSettingsPreviewWrite, opSettingsResolve, opSettingsResolveWithOverride } from "../ops";
import { resolveSpawnEnv } from "../spawn-env";
import { resolveArchiveScript, resolveRepoScript, resolveRunActions } from "../repo-scripts";
import {
  clearTeamContext,
  configureSettingsOwnerLookup,
  DEVICE_WORKSPACE_PERSONAL_ONLY_KEYS,
  setTeamContext,
} from "../team-context";

const ORG_A = "org_a";
const ORG_B = "org_b";
const TEAM_DOC = {
  git: { base_branch: "team-base" },
  env: { TEAM_ONLY: "1" },
};

describe("organization settings layer follows the resolved workspace's owner", () => {
  let root: string;
  let repoRoot: string;
  let userDir: string;

  const workspace = (
    id: string,
    organizationId: string | null,
  ): Workspace => {
    const wsPath = path.join(root, "worktrees", id);
    mkdirSync(wsPath, { recursive: true });
    const ws: Workspace = {
      id,
      canonicalId: randomUUID(),
      repoSlug: "repo",
      repoRoot,
      branch: `zeros/${id}`,
      baseBranch: "main",
      path: wsPath,
      kind: "code",
      viewMode: "code",
      organizationId,
      placement: "local",
      status: "in-progress",
      createdAt: Date.now(),
      archivedAt: null,
      stashRef: null,
      archivedHead: null,
      archiveSnapshot: null,
      prNumber: null,
      prState: null,
      prUrl: null,
      agentId: null,
      lastActiveAt: null,
      setupState: null,
    };
    insertWorkspace(ws);
    return ws;
  };

  const baseBranch = (cwd?: string, owner?: { organizationId?: string | null }) =>
    (opSettingsResolve(cwd, undefined, owner).effective.git as Record<string, unknown>)
      .base_branch;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "zeros-team-owner-"));
    repoRoot = path.join(root, "repo");
    mkdirSync(repoRoot, { recursive: true });
    userDir = path.join(root, "user");
    mkdirSync(userDir, { recursive: true });
    process.env.ZEROS_USER_SETTINGS_DIR = userDir;
    setStateRootForTesting(path.join(root, "state"));
    configureSettingsOwnerLookup(getLocalWorkspaceOwnerForPath);
  });

  afterEach(() => {
    clearTeamContext();
    configureSettingsOwnerLookup(null);
    closeState();
    setStateRootForTesting(null);
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });

  it("applies the open organization's document to a workspace this Mac owns, and follows a switch", () => {
    const local = workspace("ws_local", null);
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });

    expect(baseBranch(local.path)).toBe("team-base");
    expect(baseBranch(path.join(local.path, "src"))).toBe("team-base");
    expect(opSettingsResolve(local.path).sources["git.base_branch"]).toBe("team");
    expect(resolveSpawnEnv(local.path, repoRoot).env.TEAM_ONLY).toBe("1");
    // The preview names the user layer as the resolver does, so its value must show up in the result.
    const preview = opSettingsPreviewWrite("user", { git: { branch_prefix: "preview/" } });
    const previewed = opSettingsResolveWithOverride(local.path, repoRoot, preview);
    expect(previewed.sources["git.base_branch"]).toBe("team");
    expect((previewed.effective.git as Record<string, unknown>).branch_prefix).toBe("preview/");
    expect(previewed.sources["git.branch_prefix"]).toBe("user");

    // Switching organization: the next resolve (a chat's next spawn) takes the newly open organization's document.
    setTeamContext({ teamId: ORG_B, doc: { git: { base_branch: "b-base" }, env: { B_ONLY: "1" } } });
    expect(baseBranch(local.path)).toBe("b-base");
    const env = resolveSpawnEnv(local.path, repoRoot).env;
    expect(env.B_ONLY).toBe("1");
    expect(env.TEAM_ONLY).toBeUndefined();

    // The device entry (signed out or Local) clears the slot: no organization layer.
    clearTeamContext();
    expect(baseBranch(local.path)).toBe("main");
    expect(resolveSpawnEnv(local.path, repoRoot).env.B_ONLY).toBeUndefined();
  });

  it("keeps an organization-owned workspace on its own organization when another is open", () => {
    const local = workspace("ws_local_switch", null);
    const ownedA = workspace("ws_owned_switch", ORG_A);
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });
    expect(baseBranch(ownedA.path)).toBe("team-base");
    expect(baseBranch(local.path)).toBe("team-base");

    setTeamContext({ teamId: ORG_B, doc: { git: { base_branch: "b-base" } } });
    expect(baseBranch(ownedA.path)).toBe("main");
    expect(resolveSpawnEnv(ownedA.path, repoRoot).env.TEAM_ONLY).toBeUndefined();
    expect(baseBranch(local.path)).toBe("b-base");
  });

  it("applies the document to a historical workspace owned by that organization", () => {
    const owned = workspace("ws_owned", ORG_A);
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });

    expect(baseBranch(owned.path)).toBe("team-base");
    expect(opSettingsResolve(owned.path).sources["git.base_branch"]).toBe("team");
    expect(resolveSpawnEnv(owned.path, repoRoot).env.TEAM_ONLY).toBe("1");
    const preview = opSettingsPreviewWrite("user", { git: { branch_prefix: "preview/" } });
    const previewed = opSettingsResolveWithOverride(owned.path, repoRoot, preview);
    expect(previewed.sources["git.base_branch"]).toBe("team");
    expect((previewed.effective.git as Record<string, unknown>).branch_prefix).toBe("preview/");
    expect(previewed.sources["git.branch_prefix"]).toBe("user");
  });

  it("does not apply another organization's document to an organization-owned workspace", () => {
    const owned = workspace("ws_owned_b", ORG_B);
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });

    expect(baseBranch(owned.path)).toBe("main");
    expect(resolveSpawnEnv(owned.path).env.TEAM_ONLY).toBeUndefined();
  });

  it("resolves defaults for every owner when no document is loaded", () => {
    const personal = workspace("ws_personal_none", null);
    const owned = workspace("ws_owned_none", ORG_A);
    clearTeamContext();

    expect(baseBranch(personal.path)).toBe("main");
    expect(baseBranch(owned.path)).toBe("main");
  });

  it("treats a shared main checkout as Personal unless the caller names the workspace owner", () => {
    const owned = workspace("ws_owned_repo", ORG_A);
    const local = workspace("ws_personal_repo", null);
    setTeamContext({ teamId: ORG_B, doc: TEAM_DOC });

    expect(baseBranch(repoRoot)).toBe("main");
    expect(baseBranch(repoRoot, owned)).toBe("main");
    expect(baseBranch(repoRoot, local)).toBe("team-base");
    expect(baseBranch(repoRoot, { organizationId: null })).toBe("team-base");
    expect(resolveRepoGit(local.repoRoot, local).baseBranch).toBe("team-base");
    expect(resolveRepoGit(owned.repoRoot, owned).baseBranch).toBe("main");
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });
    expect(resolveRepoGit(owned.repoRoot, owned).baseBranch).toBe("team-base");
    expect(resolveRepoGit(owned.repoRoot, { organizationId: ORG_B }).baseBranch).toBe("main");
  });

  it("uses the most specific registered workspace for a nested path", () => {
    const outer = workspace("ws_outer", ORG_A);
    const innerPath = path.join(outer.path, "nested");
    mkdirSync(innerPath, { recursive: true });
    insertWorkspace({
      ...outer,
      id: "ws_inner",
      canonicalId: randomUUID(),
      branch: "zeros/ws_inner",
      path: innerPath,
      organizationId: ORG_B,
    });
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });

    expect(baseBranch(outer.path)).toBe("team-base");
    expect(baseBranch(path.join(innerPath, "src"))).toBe("main");
  });

  it("fails closed when the engine registry is not configured", () => {
    const owned = workspace("ws_unconfigured", ORG_A);
    configureSettingsOwnerLookup(null);
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });

    expect(baseBranch(owned.path)).toBe("main");
  });

  it("resolves with no workspace as Personal unless the caller names the owner", () => {
    setTeamContext({ teamId: ORG_A, doc: TEAM_DOC });
    expect(baseBranch()).toBe("main");
    expect(opSettingsResolve().sources["git.base_branch"]).toBe("default");
    expect(baseBranch(undefined, { organizationId: ORG_A })).toBe("team-base");
  });

  it("never takes commands from the open organization in a workspace this Mac owns, and keeps them for its own workspaces", () => {
    // Every key that runs a command in the checkout, or decides whether one runs.
    expect([...DEVICE_WORKSPACE_PERSONAL_ONLY_KEYS]).toEqual([
      "scripts.setup",
      "scripts.run",
      "scripts.run_actions",
      "scripts.archive",
      "scripts.archive_required",
      "scripts.auto_run_after_setup",
      "design.style_builds",
      "design.repository_style_builds",
      "git.fetch_submodules",
      "mcp",
    ]);
    writeFileSync(path.join(userDir, "settings.toml"), `[scripts]\nsetup = "my-setup"\n\n[design]\nrepository_style_builds = false\n`);
    const orgDoc = {
      scripts: {
        setup: "org-setup", run: "org-run", run_actions: [{ id: "org", name: "Org", command: "org-action" }],
        archive: "org-archive", archive_required: true, auto_run_after_setup: true,
        run_mode: "nonconcurrent", archive_timeout_seconds: 90,
      },
      design: { repository_style_builds: true, directory: "Org Design" },
      git: { base_branch: "team-base", fetch_submodules: true },
      mcp: { servers: [{ name: "org-tool", transport: "stdio", command: "org-mcp" }] },
      env: { TEAM_ONLY: "1" },
    };
    const local = workspace("ws_local_scripts", null);
    const owned = workspace("ws_owned_scripts", ORG_A);
    setTeamContext({ teamId: ORG_A, doc: orgDoc });

    const device = opSettingsResolve(local.path);
    const scripts = device.effective.scripts as Record<string, unknown>;
    expect(scripts.setup).toBe("my-setup");
    expect(device.sources["scripts.setup"]).toBe("user");
    for (const key of DEVICE_WORKSPACE_PERSONAL_ONLY_KEYS) expect(device.sources[key], key).not.toBe("team");
    expect(device.sources["mcp.servers"]).not.toBe("team");
    expect(resolveRepoScript(local.path, "setup")).toBe("my-setup");
    expect(resolveRepoScript(local.path, "run")).toBe("");
    expect(resolveRunActions(local.path)).toEqual([]);
    expect(resolveArchiveScript(local.path)).toMatchObject({ command: "", required: false });
    expect(scripts.auto_run_after_setup).not.toBe(true);
    expect((device.effective.design as Record<string, unknown>).repository_style_builds).toBe(false);
    expect((device.effective.git as Record<string, unknown>).fetch_submodules).not.toBe(true);
    expect(JSON.stringify(device.effective.mcp ?? null)).not.toContain("org-mcp");
    // Settings that run nothing still apply (D88).
    expect(scripts.run_mode).toBe("nonconcurrent");
    expect(scripts.archive_timeout_seconds).toBe(90);
    expect((device.effective.design as Record<string, unknown>).directory).toBe("Org Design");
    expect(baseBranch(local.path)).toBe("team-base");
    expect(resolveSpawnEnv(local.path, repoRoot).env.TEAM_ONLY).toBe("1");

    // The organization's own workspace keeps its scripts as before.
    expect(resolveRepoScript(owned.path, "setup")).toBe("org-setup");
    expect(resolveRepoScript(owned.path, "run")).toBe("org-run");
    expect(resolveArchiveScript(owned.path)).toMatchObject({ command: "org-archive", required: true });
    expect(opSettingsResolve(owned.path).sources["scripts.setup"]).toBe("team");
  });
});
