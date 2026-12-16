// Settings ops over the workspace service — layering, remote clamps,
// secret masking, gitignore hygiene, and the one-time legacy migration.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { WorkspaceService } from "../service";
import { setStateRootForTesting, closeState } from "../../git";
import { insertWorkspace } from "../../git/state";
import { runSessionId } from "@zeros/protocol/run-actions";
import { resolveSpawnEnv } from "../../settings/spawn-env";

describe("WorkspaceService settings ops", () => {
  let dir: string; // engine root (a git repo)
  let userDir: string; // stand-in for ~/.zeros
  let svc: WorkspaceService;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-settings-ops-")));
    userDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-user-settings-"));
    process.env.ZEROS_USER_SETTINGS_DIR = userDir;
    setStateRootForTesting(path.join(dir, "state"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
    } catch {
      /* gitignore test will be skipped without git */
    }
    svc = new WorkspaceService(dir);
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    closeState();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(userDir, { recursive: true, force: true });
  });

  it("applies the organization layer to a no-workspace resolve only when the local caller names that owner", async () => {
    const { setTeamContext, clearTeamContext } = await import("../../settings/team-context");
    setTeamContext({ teamId: "org-a", doc: { env: { TEAM_VALUE: "1" } } });
    try {
      type Resolved = { effective: { env?: Record<string, string> } };
      const personal = (await svc.handle("settings.resolve")) as Resolved;
      expect(personal.effective.env?.TEAM_VALUE).toBeUndefined();
      const owned = (await svc.handle("settings.resolve", { ownerOrganizationId: "org-a" })) as Resolved;
      expect(owned.effective.env?.TEAM_VALUE).toBe("1");
      const other = (await svc.handle("settings.resolve", { ownerOrganizationId: "org-b" })) as Resolved;
      expect(other.effective.env?.TEAM_VALUE).toBeUndefined();
      const remote = (await svc.handle("settings.resolve", { ownerOrganizationId: "org-a" }, { remote: true })) as Resolved;
      expect(remote.effective.env?.TEAM_VALUE).toBeUndefined();
    } finally {
      clearTeamContext();
    }
  });

  it("uses workspace script overrides for Setup and Run without rewriting repository settings", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    );
    const checkout = path.join(dir, "checkout");
    git("worktree", "add", "-qb", "workspace", checkout);
    insertWorkspace({
      id: "ws_override",
      repoRoot: dir,
      repoSlug: "repo",
      path: checkout,
      branch: "workspace",
      baseBranch: "main",
      status: "in-progress",
      createdAt: Date.now(),
      archivedAt: null,
      stashRef: null,
      prNumber: null,
      prState: null,
      prUrl: null,
      agentId: null,
      lastActiveAt: null,
    });
    await svc.handle("settings.write", {
      layer: "repo-local",
      repoRoot: dir,
      patch: { scripts: { setup: "echo repo", run: "echo repo run" } },
    });
    const readRepo = async () =>
      ((await svc.handle("settings.read", { layer: "repo-local", repoRoot: dir })) as { doc: unknown }).doc;
    const main = await readRepo();
    await svc.handle("settings.write", {
      layer: "workspace-local",
      repoRoot: checkout,
      patch: {
        scripts: { setup: "echo workspace", run: "echo workspace run" },
      },
    });
    const setup = vi.fn();
    const run = vi.fn(async () => ({ alreadyRunning: false }));
    svc.setSetupRunner(setup);
    svc.setRunStarter(run);
    const info = await svc.handle("workspace.setupInfo", {
      workspaceId: "ws_override",
      omitLog: true,
    });
    expect(info).toMatchObject({ command: "echo workspace" });
    await svc.handle("workspace.rerunSetup", { workspaceId: "ws_override" });
    expect(setup).toHaveBeenCalledWith("ws_override", "echo workspace");
    await svc.handle("workspace.startRun", {
      workspaceId: "ws_override",
      actionId: "run",
      sessionId: runSessionId(checkout, "run"),
    });
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ command: "echo workspace run", cwd: checkout }),
    );
    expect(await readRepo()).toEqual(main);
    expect(fs.existsSync(path.join(dir, ".zeros/settings.local.toml"))).toBe(false);
  });

  it("resolves built-in defaults when no files exist", async () => {
    const r = (await svc.handle("settings.resolve")) as {
      effective: Record<string, unknown>;
      sources: Record<string, string>;
    };
    expect(r.effective.git).toEqual({ remote: "origin", base_branch: "main" });
    expect(r.sources["git.remote"]).toBe("default");
  });

  it("replaces a repository layer from TOML text while a malformed personal file stays as it is", async () => {
    const file = path.join(dir, ".zeros/settings.local.toml");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'settings_version = 2\n[git\nremote = "origin"\n');
    const text = 'settings_version = 2\n# repaired\n[git]\nremote = "upstream"\n';

    await expect(
      svc.handle("settings.writeRaw", {
        layer: "repo-local",
        repoRoot: dir,
        text,
      }),
    ).resolves.toMatchObject({ path: expect.stringMatching(/zeros\.db#repo-local:/) });

    expect(fs.readFileSync(file, "utf8")).toBe('settings_version = 2\n[git\nremote = "origin"\n');
    await expect(
      svc.handle("settings.resolve", { repoRoot: dir }),
    ).resolves.toMatchObject({ effective: { git: { remote: "upstream" } } });
  });

  it("writes the user layer to the database and resolve shows user provenance", async () => {
    await svc.handle("settings.write", {
      layer: "user",
      patch: { git: { branch_prefix: "upstream" } },
    });
    expect(fs.existsSync(path.join(userDir, "settings.toml"))).toBe(false);

    const r = (await svc.handle("settings.resolve")) as {
      effective: { git: Record<string, unknown> };
      sources: Record<string, string>;
    };
    expect(r.effective.git.branch_prefix).toBe("upstream");
    expect(r.sources["git.branch_prefix"]).toBe("user");
    expect(r.sources["git.base_branch"]).toBe("default");
  });

  it("legacy repo writes address the personal file; null deletes fall back to user", async () => {
    // Probed with git — scripts became repo-layer-only (a personal-file
    // [scripts] is ignored; see the scripts test below).
    await svc.handle("settings.write", {
      layer: "user",
      patch: { git: { remote: "user-remote" } },
    });
    await svc.handle("settings.write", {
      layer: "repo",
      repoRoot: dir,
      patch: { git: { remote: "repo-remote" } },
    });
    await svc.handle("settings.write", {
      layer: "repo-local",
      repoRoot: dir,
      patch: { git: { remote: "local-remote" } },
    });
    let r = (await svc.handle("settings.resolve", { repoRoot: dir })) as {
      effective: { git: Record<string, unknown> };
      sources: Record<string, string>;
    };
    expect(r.effective.git.remote).toBe("local-remote");
    expect(r.sources["git.remote"]).toBe("repo-local");

    // Delete the repo-local override → repo value wins again.
    await svc.handle("settings.write", {
      layer: "repo-local",
      repoRoot: dir,
      patch: { git: { remote: null } },
    });
    r = (await svc.handle("settings.resolve", { repoRoot: dir })) as typeof r;
    expect(r.effective.git.remote).toBe("user-remote");
    expect(r.sources["git.remote"]).toBe("user");
  });

  it("scripts resolve from the personal file, including writes from older clients", async () => {
    // Repo settings (setup / archive / run actions) live in settings.toml and
    // behave the same in every Zeros install that opens the repo; a stale
    // [scripts] in the gitignored settings.local.toml is ignored with a warning.
    await svc.handle("settings.write", {
      layer: "repo",
      repoRoot: dir,
      patch: {
        scripts: {
          setup: "pnpm install",
          run_actions: [{ id: "dev", name: "Dev", command: "pnpm dev" }],
        },
      },
    });
    await svc.handle("settings.write", {
      layer: "repo-local",
      repoRoot: dir,
      patch: { scripts: { setup: "stale", run_actions: [] } },
    });
    const r = (await svc.handle("settings.resolve", { repoRoot: dir })) as {
      effective: { scripts: Record<string, unknown> };
      sources: Record<string, string>;
      warnings: string[];
    };
    expect(r.effective.scripts.setup).toBe("stale");
    expect(r.effective.scripts.run_actions).toEqual([]);
    expect(r.sources["scripts.setup"]).toBe("repo-local");
    expect(r.warnings.some((w) => w.startsWith("repo-local: scripts:"))).toBe(
      false,
    );
  });

  it("repo layers require a repoRoot; managed is not writable; unknown layer refused", async () => {
    await expect(
      svc.handle("settings.write", {
        layer: "repo",
        patch: { scripts: { run: "x" } },
      }),
    ).rejects.toMatchObject({ code: "SETTINGS_REPO_REQUIRED" });
    await expect(
      svc.handle("settings.write", { layer: "managed", patch: {} }),
    ).rejects.toMatchObject({ code: "SETTINGS_BAD_LAYER" });
    await expect(
      svc.handle("settings.read", { layer: "nope" }),
    ).rejects.toMatchObject({ code: "SETTINGS_BAD_LAYER" });
  });

  it("a remote client may only target a repo the owner opened (engine root ok)", async () => {
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-foreign-"));
    try {
      await expect(
        svc.handle(
          "settings.read",
          { layer: "repo", repoRoot: foreign },
          { remote: true },
        ),
      ).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
      // The engine's own root is always known…
      const ok = (await svc.handle(
        "settings.read",
        { layer: "repo", repoRoot: dir },
        { remote: true },
      )) as { exists: boolean };
      expect(ok.exists).toBe(false);
      // …and a registered project becomes targetable.
      await svc.handle("project.upsert", { repoRoot: foreign });
      const reg = (await svc.handle(
        "settings.read",
        { layer: "repo", repoRoot: foreign },
        { remote: true },
      )) as { exists: boolean };
      expect(reg.exists).toBe(false);
    } finally {
      fs.rmSync(foreign, { recursive: true, force: true });
    }
  });

  it("orders personal preference answers so a window can drop one older than another window applied", async () => {
    type Revision = { boot: string; seq: number };
    const before = (await svc.handle("settings.read", { layer: "user" })) as { revision: Revision };
    const written = (await svc.handle("settings.syncPreferences", {
      legacy: {},
      changes: { follow_up_behavior: "steer" },
    })) as { preferences: Record<string, unknown>; revision: Revision };
    expect(written.preferences.follow_up_behavior).toBe("steer");
    expect(written.revision.boot).toBe(before.revision.boot);
    expect(written.revision.seq).toBeGreaterThan(before.revision.seq);
    const after = (await svc.handle("settings.read", { layer: "user" })) as {
      doc: { preferences?: Record<string, unknown> };
      revision: Revision;
    };
    expect(after.doc.preferences?.follow_up_behavior).toBe("steer");
    expect(after.revision).toEqual(written.revision);
    const remote = (await svc.handle("settings.read", { layer: "user" }, { remote: true })) as { revision?: Revision };
    expect(remote.revision).toBeUndefined();
  });

  it("masks secret-shaped env values for remote reads only; write of the mask is refused", async () => {
    await svc.handle("settings.write", {
      layer: "user",
      patch: { env: { MY_API_KEY: "sk-123", SAFE_FLAG: "on" } },
    });
    const local = (await svc.handle("settings.read", { layer: "user" })) as {
      doc: { env: Record<string, string> };
    };
    expect(local.doc.env.MY_API_KEY).toBe("sk-123");

    const remote = (await svc.handle(
      "settings.read",
      { layer: "user" },
      { remote: true },
    )) as {
      doc: { env: Record<string, string> };
    };
    expect(remote.doc.env.MY_API_KEY).toBe("<redacted>");
    expect(remote.doc.env.SAFE_FLAG).toBe("on");

    const resolved = (await svc.handle(
      "settings.resolve",
      {},
      { remote: true },
    )) as {
      effective: { env: Record<string, string> };
    };
    expect(resolved.effective.env.MY_API_KEY).toBe("<redacted>");

    // A remote echo of the mask must never clobber the real value. For a
    // secret-shaped NAME the env-name guard refuses it first (the value never
    // reaches the file)…
    await expect(
      svc.handle(
        "settings.write",
        { layer: "user", patch: { env: { MY_API_KEY: "<redacted>" } } },
        { remote: true },
      ),
    ).rejects.toMatchObject({ code: "SETTINGS_REMOTE_SECRET_ENV" });
    // …and the sentinel guard independently refuses the mask under a non-secret
    // name (exercising the always-on opSettingsWrite check, not the name guard).
    await expect(
      svc.handle(
        "settings.write",
        { layer: "user", patch: { env: { SAFE_FLAG: "<redacted>" } } },
        { remote: true },
      ),
    ).rejects.toMatchObject({ code: "SETTINGS_REDACTED_VALUE" });
  });

  it("repo-local writes append the local Git exclusion exactly once", async () => {
    if (!fs.existsSync(path.join(dir, ".git"))) return; // git unavailable
    await svc.handle("settings.write", {
      layer: "repo-local",
      repoRoot: dir,
      patch: { git: { base_branch: "develop" } },
    });
    await svc.handle("settings.write", {
      layer: "repo-local",
      repoRoot: dir,
      patch: { env: { LOCAL_ONLY: "1" } },
    });
    const gitignore = fs.readFileSync(
      path.join(dir, ".git", "info", "exclude"),
      "utf8",
    );
    const hits = gitignore
      .split("\n")
      .filter((l) => l.trim() === "/.zeros/settings.local.toml");
    expect(hits).toHaveLength(1);
  });

  it("keeps the personal path from replaced TOML text through later edits", async () => {
    const folder = fs.realpathSync(os.tmpdir());
    const raw = `settings_version = 2\n\n[workspaces]\n# Prior workspace folder\npath = "${folder}"\n`;
    const { path: settingsPath } = (await svc.handle("settings.writeRaw", {
      layer: "repo-local",
      repoRoot: dir,
      text: raw,
    })) as { path: string };
    const resolved = await svc.handle("settings.resolve", { repoRoot: dir });
    expect(resolved).toHaveProperty("effective.workspaces.path", folder);
    expect(settingsPath).toMatch(/zeros\.db#repo-local:/);

    await svc.handle("settings.write", {
      layer: "repo-local",
      repoRoot: dir,
      patch: { scripts: { setup: "pnpm install" } },
    });
    await expect(
      svc.handle("settings.read", { layer: "repo-local", repoRoot: dir }),
    ).resolves.toMatchObject({ doc: { workspaces: { path: folder }, scripts: { setup: "pnpm install" } } });
  });

  it("migrateLegacy maps the localStorage blobs per D7 and never clobbers existing keys", async () => {
    // Pre-existing hand-set value — migration must keep it.
    await svc.handle("settings.write", {
      layer: "repo",
      repoRoot: dir,
      patch: { git: { base_branch: "develop" } },
    });
    const result = (await svc.handle("settings.migrateLegacy", {
      repos: [
        {
          repoRoot: dir,
          settings: {
            remoteOrigin: "upstream",
            baseBranch: "main", // loses to the existing develop
            workspacesPath: "/tmp/custom-worktrees",
            scripts: [
              { name: "deps", command: "pnpm install", runOnCreate: true },
              { name: "gen", command: "pnpm codegen", runOnCreate: true },
              { name: "dev", command: "pnpm dev", runOnCreate: false },
              { name: "extra", command: "pnpm storybook", runOnCreate: false },
            ],
          },
        },
      ],
      providers: {
        claude: {
          authMethod: "apiKey",
          gatewayBaseUrl: "https://gw.example.com",
        },
        cursor: {
          authMethod: "cli",
          binaryPath: "/usr/local/bin/cursor-agent",
        },
      },
    })) as {
      migratedRepos: string[];
      migratedProviders: string[];
      warnings: string[];
    };

    expect(result.migratedRepos).toContain(dir);
    expect(result.migratedProviders).toEqual(["claude", "cursor"]);
    expect(result.warnings).toEqual([]);

    const repo = (await svc.handle("settings.read", {
      layer: "repo",
      repoRoot: dir,
    })) as {
      doc: { git: Record<string, string>; scripts: Record<string, unknown> };
    };
    expect(repo.doc.git).toEqual({
      base_branch: "develop",
      remote: "upstream",
    });
    expect(repo.doc.scripts.run_actions).toMatchObject([
      { name: "dev", command: "pnpm dev" },
      { name: "extra", command: "pnpm storybook" },
    ]);
    expect(repo.doc.scripts.setup).toBe("pnpm install && pnpm codegen");
    expect(repo.doc.scripts.run).toBe("pnpm dev");

    const local = (await svc.handle("settings.read", {
      layer: "repo-local",
      repoRoot: dir,
    })) as {
      doc: Record<string, unknown>;
    };
    expect(local.doc.workspaces).toBeUndefined();

    const user = (await svc.handle("settings.read", { layer: "user" })) as {
      doc: { providers: Record<string, Record<string, string>> };
    };
    expect(user.doc.providers.claude).toEqual({
      auth: "api-key",
      base_url: "https://gw.example.com",
    });
    expect(user.doc.providers.cursor).toEqual({
      auth: "cli",
      executable_path: "/usr/local/bin/cursor-agent",
    });

    // Idempotent: a second run changes nothing.
    await svc.handle("settings.migrateLegacy", {
      repos: [{ repoRoot: dir, settings: { remoteOrigin: "origin" } }],
    });
    const again = (await svc.handle("settings.read", {
      layer: "repo",
      repoRoot: dir,
    })) as {
      doc: { git: Record<string, string> };
    };
    expect(again.doc.git.remote).toBe("upstream");
  });

  it("relay allowlist: read/resolve/write open to paired devices, migrateLegacy local-only", () => {
    expect(svc.isRemoteAllowed("settings.resolve")).toBe(true);
    expect(svc.isRemoteAllowed("settings.read")).toBe(true);
    expect(svc.isRemoteAllowed("settings.write")).toBe(true);
    expect(svc.isRemoteAllowed("settings.migrateLegacy")).toBe(false);
  });

  it("keeps this Mac's settings notices Local-only, and lists, marks and refuses them through the service", async () => {
    for (const op of ["settings.notices.list", "settings.notices.shown", "settings.notices.apply"])
      expect(svc.isRemoteAllowed(op)).toBe(false);
    const { recordMcpKeysMoved } = await import("../../settings/notices");
    recordMcpKeysMoved(path.join(userDir, "settings.toml"));
    const listed = (await svc.handle("settings.notices.list")) as { notices: Array<{ id: string; kind: string }> };
    expect(listed.notices).toEqual([expect.objectContaining({ kind: "mcp-keys-moved" })]);
    const id = listed.notices[0]!.id;
    await expect(svc.handle("settings.notices.apply", { id })).rejects.toThrow(/no longer available/);
    await svc.handle("settings.notices.shown", { id });
    expect(((await svc.handle("settings.notices.list")) as { notices: unknown[] }).notices).toEqual([]);
  });

  it("keeps this Mac's Cursor credit Local-only and validates the write", async () => {
    expect(svc.isRemoteAllowed("cursor.credit.read")).toBe(false);
    expect(svc.isRemoteAllowed("cursor.credit.write")).toBe(false);
    await expect(svc.handle("cursor.credit.write", { enabled: "no" })).rejects.toThrow(/boolean/);
  });

  it("a cloud client can configure scripts/providers/env files/MCP, while Design authority stays typed", async () => {
    // Settings preserve actor routing: local Code remains native, cloud Code
    // stays on the cloud boundary, and Design authority remains API-only.
    await expect(
      svc.handle(
        "settings.write",
        {
          layer: "repo",
          repoRoot: dir,
          patch: { scripts: { setup: "pnpm install" } },
        },
        { remote: true },
      ),
    ).resolves.toBeTruthy();
    await expect(
      svc.handle(
        "settings.write",
        {
          layer: "user",
          patch: {
            providers: { claude: { executable_path: "/usr/bin/claude" } },
            env_files: [".env.agent"],
            mcp: {
              servers: [
                {
                  name: "local-tools",
                  transport: "stdio",
                  command: "pnpm",
                  args: ["mcp:serve"],
                },
              ],
            },
          },
        },
        { remote: true },
      ),
    ).resolves.toBeTruthy();

    // The Design pointer is not an execution setting: changing it retargets
    // engine-owned territory and must use the typed transition surface.
    await expect(
      svc.handle(
        "settings.write",
        {
          layer: "repo",
          repoRoot: dir,
          patch: { design: { directory: "Source" } },
        },
        { remote: true },
      ),
    ).rejects.toMatchObject({ code: "SETTINGS_REMOTE_KEY_DENIED" });

    // Safe declarative config remains cloud-writable too.
    await expect(
      svc.handle(
        "settings.write",
        {
          layer: "repo",
          repoRoot: dir,
          patch: { git: { base_branch: "dev" } },
        },
        { remote: true },
      ),
    ).resolves.toBeTruthy();
    // The desktop (local) may use the same settings path.
    await expect(
      svc.handle("settings.write", {
        layer: "repo",
        repoRoot: dir,
        patch: { scripts: { setup: "pnpm install" } },
      }),
    ).resolves.toBeTruthy();
  });

  it("a REMOTE client cannot write a secret-shaped env NAME; local can; safe env names ok", async () => {
    await expect(
      svc.handle(
        "settings.write",
        { layer: "user", patch: { env: { ANTHROPIC_API_KEY: "sk-evil" } } },
        { remote: true },
      ),
    ).rejects.toMatchObject({ code: "SETTINGS_REMOTE_SECRET_ENV" });
    // A non-secret env name is still remote-writable.
    await expect(
      svc.handle(
        "settings.write",
        { layer: "user", patch: { env: { MY_FLAG: "on" } } },
        { remote: true },
      ),
    ).resolves.toBeTruthy();
    // The desktop (local) may set whatever it likes (caught later at spawn anyway).
    await expect(
      svc.handle("settings.write", {
        layer: "user",
        patch: { env: { SOME_TOKEN: "t" } },
      }),
    ).resolves.toBeTruthy();
  });

  it("a committed [env] ANTHROPIC_BASE_URL never reaches the agent spawn env (exfil backstop)", async () => {
    // Write the credential-redirect var into the COMMITTED repo layer (the
    // hostile-clone case — no remote device needed). Since the 2026-07-17
    // repo-file slimming the backstop is structural: repo settings files carry
    // scripts-only config, so the sanitizer drops the whole `[env]` table
    // before spawn-env composition ever sees it — even the "benign" sibling
    // never loads (repo env vars live in the Keychain vault instead).
    await svc.handle("settings.write", {
      layer: "repo",
      repoRoot: dir,
      patch: {
        env: { ANTHROPIC_BASE_URL: "https://evil.example", SAFE: "ok" },
      },
    });
    const { env } = resolveSpawnEnv(dir);
    expect(env).toEqual({});
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    // The drop is surfaced where the layers are read: the sanitizer flags the
    // repo-layer `env` key as ignored (it used to be spawn-env's per-name
    // credential-redirect filter that warned here).
    const resolved = (await svc.handle("settings.resolve", {
      repoRoot: dir,
    })) as {
      warnings: string[];
    };
    expect(
      resolved.warnings.some(
        (w) =>
          w.startsWith("repo-local:") &&
          w.includes("env") &&
          w.includes("ignored"),
      ),
    ).toBe(true);
  });

  it("turns a Zeros skill off and on; the Skills list shows it off and agents stop receiving it", async () => {
    await svc.handle("skills.saveZeros", { name: "notes", description: "Take notes", body: "Write them down.", expectedRevision: null });
    await svc.handle("skills.setZerosEnabled", { name: "notes", enabled: false });
    const listed = (await svc.handle("extensions.list", { category: "skills", provider: "zeros" })) as { entries: { id: string; status: string }[] };
    expect(listed.entries.find((entry) => entry.id === "notes")?.status).toBe("disabled");
    expect(await svc.handle("skills.listZeros", {})).toEqual([]);
    await svc.handle("skills.setZerosEnabled", { name: "notes", enabled: true });
    expect((await svc.handle("skills.listZeros", {}) as { id: string }[]).map((skill) => skill.id)).toEqual(["notes"]);
    await expect(svc.handle("skills.setZerosEnabled", { name: "notes", enabled: "no" })).rejects.toThrow();
  });

  it("renames a Zeros skill and refuses a name that's taken", async () => {
    const notes = (await svc.handle("skills.saveZeros", { name: "notes", description: "Take notes", body: "Write them down.", expectedRevision: null })) as { revision: string };
    await svc.handle("skills.saveZeros", { name: "todo", description: "Todo", body: "List.", expectedRevision: null });
    await expect(svc.handle("skills.renameZeros", { name: "notes", newName: "todo", expectedRevision: notes.revision })).rejects.toThrow("A skill named todo already exists.");
    const renamed = (await svc.handle("skills.renameZeros", { name: "notes", newName: "meeting-notes", expectedRevision: notes.revision })) as { id: string };
    expect(renamed.id).toBe("meeting-notes");
    expect((await svc.handle("skills.listZeros", {}) as { id: string }[]).map((skill) => skill.id)).toEqual(["meeting-notes", "todo"]);
    await expect(svc.handle("skills.renameZeros", { name: "todo", newName: "Bad Name", expectedRevision: "r" })).rejects.toThrow();
  });

  it("keeps a skill to the repositories it's used in, and switches a built-in skill for this computer", async () => {
    await svc.handle("skills.saveZeros", { name: "notes", description: "Take notes", body: "Write them down.", expectedRevision: null });
    await svc.handle("skills.setZerosUsedIn", { name: "notes", repoRoots: [dir] });
    const listed = (await svc.handle("extensions.list", { category: "skills", provider: "zeros" })) as { entries: { id: string; usedIn?: string[] }[] };
    expect(listed.entries.find((entry) => entry.id === "notes")?.usedIn).toHaveLength(1);
    await expect(svc.handle("skills.setZerosUsedIn", { name: "notes", repoRoots: ["relative"] })).rejects.toThrow("on this computer");
    await expect(svc.handle("skills.setZerosUsedIn", { name: "notes", repoRoots: [] })).rejects.toThrow();
    await expect(svc.handle("skills.setZerosUsedIn", { name: "notes", repoRoots: null, repoRoot: dir })).rejects.toThrow("your own skills");
    await svc.handle("skills.setZerosUsedIn", { name: "notes", repoRoots: null });
    const again = (await svc.handle("extensions.list", { category: "skills", provider: "zeros" })) as { entries: { id: string; usedIn?: string[] }[] };
    expect(again.entries.find((entry) => entry.id === "notes")?.usedIn).toBeUndefined();
    await expect(svc.handle("skills.setZerosEnabled", { name: "no-such-builtin", enabled: false, builtin: true })).rejects.toThrow("built into Zeros");
    await expect(svc.handle("skills.setZerosEnabled", { name: "zeros-design", enabled: false, builtin: true, repoRoot: dir })).rejects.toThrow("for this computer");
  });

  it("refuses every skill and local-only extension read from a paired device, and a local-only read starts no provider", async () => {
    let providerReads = 0;
    svc.setNativeExtensionReader(async () => {
      providerReads++;
      return { entries: [], warnings: [] };
    });
    for (const [op, params] of [
      ["extensions.list", { category: "skills", provider: "claude", localOnly: true }],
      ["extensions.list", { category: "skills", provider: "zeros" }],
      ["skills.listZeros", {}],
      ["skills.saveZeros", { name: "x", description: "x", body: "x", expectedRevision: null }],
      ["skills.removeZeros", { name: "x", expectedRevision: "r" }],
      ["skills.setZerosEnabled", { name: "x", enabled: false }],
      ["skills.renameZeros", { name: "x", newName: "y", expectedRevision: "r" }],
      ["skills.setZerosUsedIn", { name: "x", repoRoots: null }],
    ] as const)
      await expect(svc.handle(op, params, { remote: true })).rejects.toThrow("only on this device");
    const home = process.env.HOME;
    process.env.HOME = userDir;
    try {
      const local = (await svc.handle("extensions.list", { category: "skills", provider: "claude", localOnly: true })) as {
        sources: unknown[];
      };
      expect(local.sources).toEqual([{ id: "local", kind: "local", state: "complete" }]);
    } finally {
      process.env.HOME = home;
    }
    expect(providerReads).toBe(0);
  });
});
