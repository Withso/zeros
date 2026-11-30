import { describe, expect, it } from "vitest";
import { resolveSettings } from "../resolve";

describe("resolveSettings — precedence", () => {
  it("returns defaults when no layers are given", () => {
    const r = resolveSettings({});
    expect(r.effective.git).toEqual({ remote: "origin", base_branch: "main" });
    expect(r.effective.scripts).toBeUndefined();
    expect(r.effective.browser).toEqual({
      enabled: true,
      claude_enabled: false,
      auto_open: true,
    });
    expect(r.effective.computer_use).toEqual({
      enabled: true,
      show_agent_cursor: true,
      blocked_apps: [
        "com.apple.keychainaccess",
        "com.apple.Passwords",
        "com.apple.systempreferences",
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.bitwarden.desktop",
      ],
    });
    expect(r.effective.simulators).toEqual({
      enabled: true,
      idle_shutdown: "30m",
      show_agent_touches: true,
    });
    expect(r.effective.design).toBeUndefined();
    expect(r.sources["git.remote"]).toBe("default");
    expect(r.warnings).toEqual([]);
  });

  it("does not expose the retired Design isolation setting as policy", () => {
    const r = resolveSettings({
      user: { design: { isolation: { mode: "sparse" } } },
      team: { design: { isolation: { mode: "sandbox" } } },
      repo: { design: { isolation: { mode: "sandbox" } } },
      repoLocal: {
        design: { isolation: { mode: "sandbox+hardening" } },
      },
      workspaceLocal: { design: { isolation: { mode: "sandbox" } } },
      managed: {
        design: { isolation: { mode: "sandbox+hardening" } },
      },
    });

    expect(r.effective.design).toBeUndefined();
    expect(r.sources["design.isolation.mode"]).toBeUndefined();
    expect(
      r.warnings.filter((warning) => warning.includes("design.isolation")),
    ).toHaveLength(5);
  });

  it("user overrides defaults; repo-local overrides user; managed overrides all", () => {
    const r = resolveSettings({
      user: { git: { remote: "upstream" }, scripts: { run: "pnpm dev" } },
      repo: {
        git: { base_branch: "develop" },
        scripts: { run: "pnpm dev:repo" },
      },
      repoLocal: { scripts: { run: "pnpm electron:dev" } },
      managed: { git: { base_branch: "main" } },
    });
    expect(r.effective.git).toEqual({
      remote: "upstream",
      base_branch: "main",
    });
    expect(r.effective.scripts).toEqual({
      run: "pnpm electron:dev",
    });
    expect(r.sources["git.remote"]).toBe("user");
    expect(r.sources["git.base_branch"]).toBe("managed");
    expect(r.sources["scripts.run"]).toBe("repo-local");
  });

  it("workspace-local overrides repository defaults below managed policy", () => {
    const r = resolveSettings({
      repo: { git: { remote: "origin" }, scripts: { setup: "pnpm install" } },
      repoLocal: {
        git: { remote: "main-local" },
        scripts: { archive: "pnpm clean" },
      },
      workspaceLocal: { git: { remote: "this-worktree" } },
      managed: { git: { base_branch: "release" } },
    });
    expect(r.effective.git).toEqual({
      remote: "this-worktree",
      base_branch: "release",
    });
    expect(r.effective.scripts).toEqual({
      archive: "pnpm clean",
    });
    expect(r.sources["git.remote"]).toBe("workspace-local");
    expect(r.sources["scripts.setup"]).toBeUndefined();
    expect(r.sources["scripts.archive"]).toBe("repo-local");
    expect(r.sources["git.base_branch"]).toBe("managed");
  });

  it("merges env per-variable across the layers that still carry it (user/team/managed) with per-leaf provenance", () => {
    const r = resolveSettings({
      user: { env: { A: "user-a", B: "user-b" } },
      managed: { env: { B: "managed-b", C: "managed-c" } },
    });
    expect(r.effective.env).toEqual({
      A: "user-a",
      B: "managed-b",
      C: "managed-c",
    });
    expect(r.sources["env.A"]).toBe("user");
    expect(r.sources["env.B"]).toBe("managed");
    expect(r.sources["env.C"]).toBe("managed");
  });

  it("replaces arrays whole (no element-wise merge)", () => {
    const r = resolveSettings({
      user: { env_files: [".env", ".env.local"] },
      managed: { env_files: [".env.agent"] },
    });
    expect(r.effective.env_files).toEqual([".env.agent"]);
    expect(r.sources["env_files"]).toBe("managed");
  });

  it("scripts and run actions resolve from personal repository settings", () => {
    const r = resolveSettings({
      user: { scripts: { setup: "user-setup", archive: "user-clean" } },
      repoLocal: {
        scripts: {
          setup: "pnpm install",
          run_actions: [{ id: "dev", name: "Dev", command: "pnpm dev" }],
        },
      },
    });
    expect(r.effective.scripts).toEqual({
      setup: "pnpm install",
      archive: "user-clean",
      run_actions: [{ id: "dev", name: "Dev", command: "pnpm dev" }],
    });
    expect(r.sources["scripts.setup"]).toBe("repo-local");
    expect(r.sources["scripts.archive"]).toBe("user");
    expect(r.sources["scripts.run_actions"]).toBe("repo-local");
    expect(r.warnings).toEqual([]);
  });
});

describe("resolveSettings — layer hygiene", () => {
  it("ignores retired settings in saved files and still resolves their supported siblings", () => {
    const legacy = {
      workspaces: { path: "/Volumes/Fixtures/Worktrees" },
      git: { archive_on_merge: true, delete_branch_on_archive: true },
      scripts: { auto_run_after_setup: true, run_mode: "nonconcurrent" },
      models: { review: "old-review-model" },
    };
    const resolved = resolveSettings({
      user: { ...legacy, models: { ...legacy.models, default: "fable-5" } },
      team: { scripts: legacy.scripts, git: legacy.git },
      repoLocal: {
        ...legacy,
        git: { ...legacy.git, base_branch: "develop" },
        scripts: { ...legacy.scripts, setup: "pnpm install" },
      },
      workspaceLocal: { scripts: { ...legacy.scripts, archive: "pnpm clean" } },
      managed: legacy,
    });

    expect(resolved.effective.workspaces).toBeUndefined();
    expect(resolved.effective.git).toEqual({ remote: "origin", base_branch: "develop" });
    expect(resolved.effective.scripts).toEqual({ setup: "pnpm install", archive: "pnpm clean" });
    expect(resolved.effective.models).toEqual({ default: "fable-5" });
    expect(resolved.sources["workspaces.path"]).toBeUndefined();
    expect(resolved.sources["scripts.run_mode"]).toBeUndefined();
    expect(resolved.sources["models.review"]).toBeUndefined();
    expect(resolved.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("user: models.review:"),
      expect.stringContaining("team: git.archive_on_merge:"),
      expect.stringContaining("repo-local: git.delete_branch_on_archive:"),
      expect.stringContaining("repo-local: workspaces:"),
      expect.stringContaining("workspace-local: scripts.run_mode:"),
      expect.stringContaining("managed: scripts.auto_run_after_setup:"),
    ]));
  });

  it("keeps provider/model policy user-only while accepting personal repository preferences", () => {
    const r = resolveSettings({
      user: { models: { default: "fable-5" }, tool_approvals_enabled: true },
      repoLocal: {
        models: { default: "other" },
        tool_approvals_enabled: false,
      },
    });
    expect(r.effective.models).toEqual({ default: "fable-5" });
    expect(r.effective.tool_approvals_enabled).toBe(true);
    expect(r.warnings.some((w) => w.startsWith("repo-local: models"))).toBe(
      true,
    );
    expect(
      r.warnings.some((w) =>
        w.startsWith("repo-local: tool_approvals_enabled"),
      ),
    ).toBe(true);
  });

  it("keeps Claude's Chrome opt-in and lets one switch turn browser use off", () => {
    const on = resolveSettings({ user: { browser: { enabled: true } } });
    expect(on.effective.browser).toEqual({ enabled: true, claude_enabled: false, auto_open: true });
    expect(on.sources["browser.enabled"]).toBe("user");
    expect(on.sources["browser.claude_enabled"]).toBe("default");

    const off = resolveSettings({
      user: { browser: { enabled: false } },
      repoLocal: { browser: { enabled: true } },
    });
    expect(off.effective.browser).toMatchObject({ enabled: false });
    expect(off.sources["browser.enabled"]).toBe("user");
    expect(
      off.warnings.some((warning) => warning.startsWith("repo-local: browser")),
    ).toBe(true);
  });

  it("lets an organization turn browser use off for every agent", () => {
    const resolved = resolveSettings({
      user: { browser: { enabled: true, claude_enabled: true } },
      managed: { browser: { enabled: false } },
    });
    expect(resolved.effective.browser).toMatchObject({ enabled: false, claude_enabled: true });
    expect(resolved.sources["browser.enabled"]).toBe("managed");
  });

  it("ignores retired browser and computer-use switches in every layer", () => {
    for (const layer of ["user", "managed"] as const) {
      const resolved = resolveSettings({
        [layer]: {
          browser: { codex_enabled: true, in_app_enabled: true, codex_native: true, provider: "isolated" },
          computer_use: { app_access: "ask", codex_native: true },
        },
      });
      expect(resolved.effective.browser).toEqual({ enabled: true, claude_enabled: false, auto_open: true });
      expect(resolved.effective.computer_use).not.toHaveProperty("app_access");
      expect(resolved.effective.computer_use).not.toHaveProperty("codex_native");
      expect(resolved.warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining("computer_use.app_access"),
          expect.stringContaining("browser.codex_native"),
        ]),
      );
    }
  });

  it("keeps a retired opt-out in force in the layer that set it", () => {
    // A managed opt-out stays locked without rewriting the settings file.
    for (const browser of [{ codex_enabled: false }, { in_app_enabled: false }]) {
      const resolved = resolveSettings({
        user: { browser: { enabled: true }, computer_use: { show_agent_cursor: true } },
        managed: { browser: { ...browser, show_agent_cursor: false } },
      });
      expect(resolved.effective.browser).toMatchObject({ enabled: false });
      expect(resolved.sources["browser.enabled"]).toBe("managed");
      expect(resolved.effective.computer_use).toMatchObject({ show_agent_cursor: false });
      expect(resolved.sources["computer_use.show_agent_cursor"]).toBe("managed");
      expect(resolved.effective.browser).not.toHaveProperty("in_app_enabled");
      expect(resolved.effective.browser).not.toHaveProperty("show_agent_cursor");
    }
    const user = resolveSettings({ user: { browser: { enabled: true, in_app_enabled: false } } });
    expect(user.effective.browser).toMatchObject({ enabled: false });
    expect(user.sources["browser.enabled"]).toBe("user");
  });

  it("turns browser use off where an organization required asking before every website", () => {
    // With per-site prompts gone, managed always-ask must fail closed.
    const managed = resolveSettings({
      user: { browser: { enabled: true } },
      managed: { browser: { navigation_approval: "always-ask" } },
    });
    expect(managed.effective.browser).toMatchObject({ enabled: false });
    expect(managed.sources["browser.enabled"]).toBe("managed");
    expect(managed.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("managed: browser.navigation_approval")]),
    );
    for (const doc of [
      { managed: { browser: { navigation_approval: "always-allow" } } },
      { user: { browser: { navigation_approval: "always-ask" } } },
    ]) {
      expect(resolveSettings(doc).effective.browser).toMatchObject({ enabled: true });
    }
  });

  it("does not mutate a layer while folding its retired keys", () => {
    const managed = { browser: { in_app_enabled: false, show_agent_cursor: false } };
    const snapshot = structuredClone(managed);
    resolveSettings({ managed });
    expect(managed).toEqual(snapshot);
  });

  it("enables public agent controls by default while preserving computer-use opt-outs", () => {
    const defaults = resolveSettings({});
    expect(defaults.effective.browser).toMatchObject({ enabled: true });
    expect(defaults.effective.computer_use).toMatchObject({ enabled: true });
    expect(defaults.effective.simulators).toMatchObject({ enabled: true });
    for (const layer of ["user", "managed"] as const) {
      const disabled = resolveSettings({ [layer]: { computer_use: { enabled: false } } });
      expect(disabled.effective.computer_use).toMatchObject({ enabled: false });
      expect(disabled.sources["computer_use.enabled"]).toBe(layer);
    }
  });

  it("lets an organization lock computer use and ignores repository files", () => {
    const resolved = resolveSettings({
      user: {
        computer_use: {
          enabled: true,
          blocked_apps: ["com.apple.Notes"],
        },
      },
      repoLocal: { computer_use: { enabled: true } },
      managed: { computer_use: { enabled: false } },
    });
    expect(resolved.effective.computer_use).toMatchObject({
      enabled: false,
      blocked_apps: ["com.apple.Notes"],
    });
    expect(resolved.sources["computer_use.enabled"]).toBe("managed");
    expect(resolved.sources["computer_use.blocked_apps"]).toBe("user");
    expect(resolved.warnings).toEqual([
      expect.stringContaining("repo-local: computer_use: user-only key"),
    ]);
  });

  it("lets an organization lock simulator access and ignores repository files", () => {
    const resolved = resolveSettings({
      user: { simulators: { enabled: true, idle_shutdown: "never" } },
      repoLocal: { simulators: { idle_shutdown: "15m" } },
      managed: { simulators: { enabled: false } },
    });
    expect(resolved.effective.simulators).toEqual({
      enabled: false,
      idle_shutdown: "never",
      show_agent_touches: true,
    });
    expect(resolved.sources["simulators.enabled"]).toBe("managed");
    expect(resolved.sources["simulators.idle_shutdown"]).toBe("user");
    expect(resolved.warnings).toEqual([
      expect.stringContaining("repo-local: simulators: user-only key"),
    ]);
  });

  it("drops invalid leaves with warnings but keeps valid siblings", () => {
    const r = resolveSettings({
      repoLocal: {
        scripts: { run: "pnpm dev", setup: 42 },
      },
      user: { env: { GOOD: "yes", BAD: 7 } },
    });
    expect(r.effective.scripts).toEqual({ run: "pnpm dev" });
    expect(r.effective.env).toEqual({ GOOD: "yes" });
    expect(r.warnings.some((w) => w.includes("scripts.setup"))).toBe(true);
    expect(r.warnings.some((w) => w.includes("env.BAD"))).toBe(true);
  });

  it("ignores repository env and retired shared/worktree settings", () => {
    const r = resolveSettings({
      user: { env: { A: "user-a" } },
      repo: { env: { A: "repo" }, mcp: { servers: [] } },
      repoLocal: { env: { B: "local" }, env_files: [".env"] },
      workspaceLocal: { env: { C: "worktree" } },
    });
    expect(r.effective.env).toEqual({ A: "user-a" });
    expect(r.effective.env_files).toBeUndefined();
    expect(r.effective.mcp).toBeUndefined();
    expect(r.sources["env.A"]).toBe("user");
    expect(r.warnings.some((w) => w.startsWith("repo-local: env:"))).toBe(true);
    expect(r.warnings.some((w) => w.startsWith("repo-local: env_files:"))).toBe(
      true,
    );
  });

  it("personal script overrides replace arrays and clearing them falls back to user defaults", () => {
    const user = {
      scripts: {
        setup: "default",
        run_actions: [{ id: "a", name: "A", command: "x" }],
      },
    };
    const r = resolveSettings({
      user,
      repoLocal: { scripts: { setup: "personal", run_actions: [] } },
    });
    expect(r.effective.scripts).toEqual({
      setup: "personal",
      run_actions: [],
    });
    expect(r.sources["scripts.setup"]).toBe("repo-local");
    expect(r.warnings).toEqual([]);
    expect(
      resolveSettings({ user, repoLocal: {} }).effective.scripts,
    ).toMatchObject(user.scripts);
  });

  it("drops a section that is not a table, keeps the rest of the document", () => {
    const r = resolveSettings({
      repoLocal: { scripts: "pnpm dev", git: { base_branch: "dev" } },
    });
    expect(r.effective.scripts).toBeUndefined();
    expect((r.effective.git as Record<string, unknown>).base_branch).toBe(
      "dev",
    );
    expect(
      r.warnings.some((w) => w.includes("scripts: expected a table")),
    ).toBe(true);
  });

  it("validates providers per-entry", () => {
    const r = resolveSettings({
      user: {
        providers: {
          claude: { auth: "cli", base_url: "https://gw.example.com" },
          cursor: { auth: "carrier-pigeon" },
        },
      },
    });
    expect(r.effective.providers).toEqual({
      claude: { auth: "cli", base_url: "https://gw.example.com" },
      cursor: {},
    });
    expect(r.warnings.some((w) => w.includes("providers.cursor.auth"))).toBe(
      true,
    );
  });
});

describe("resolveSettings — forward compat + purity", () => {
  it("preserves unknown user keys but excludes unsupported repository fields", () => {
    const r = resolveSettings({
      user: {
        future_feature: { knob: 1 },
        scripts: { future_script_key: "x" },
      },
      repoLocal: { future_feature: { other: 2 } },
    });
    expect(r.effective.future_feature).toEqual({ knob: 1 });
    expect(
      (r.effective.scripts as Record<string, unknown>).future_script_key,
    ).toBe("x");
    expect(r.sources["future_feature.knob"]).toBe("user");
    expect(r.sources["future_feature.other"]).toBeUndefined();
  });

  it("excludes $schema from the effective tree", () => {
    const r = resolveSettings({
      user: { $schema: "https://zeros.build/schemas/settings.schema.json" },
    });
    expect(r.effective.$schema).toBeUndefined();
    expect(r.sources["$schema"]).toBeUndefined();
  });

  it("clears stale leaf provenance when a stronger layer replaces a table with a scalar (and vice versa)", () => {
    const r = resolveSettings({
      user: { future: { nested: "a" } },
      managed: { future: "flat" },
    });
    expect(r.effective.future).toBe("flat");
    expect(r.sources["future"]).toBe("managed");
    expect(r.sources["future.nested"]).toBeUndefined();
  });

  it("does not mutate input layer documents", () => {
    const user = { env: { A: "1" } };
    const repo = { env: { B: "2" } };
    resolveSettings({ user, repo });
    expect(user).toEqual({ env: { A: "1" } });
    expect(repo).toEqual({ env: { B: "2" } });
  });
});
