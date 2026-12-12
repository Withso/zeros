import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { opSettingsRead, opSettingsResolve, opSettingsWrite } from "../ops";
import { resetLocalSettingsLayersForTesting } from "../local-layers";
import { personalRepoRoot } from "../personal-repo";
import { resolveSettings } from "../resolve";
import { setupFreshSettingsDb } from "./helpers/fresh-settings-db";

setupFreshSettingsDb();

describe("personal repository settings", () => {
  let root: string;
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const local = () => path.join(repo, ".zeros/settings.local.toml");
  const legacy = () => path.join(repo, ".zeros/settings.toml");

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "zeros-personal-settings-"));
    repo = path.join(root, "repo");
    mkdirSync(path.join(repo, ".zeros"), { recursive: true });
    process.env.ZEROS_USER_SETTINGS_DIR = path.join(root, "user");
    git("init", "-q");
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });

  it("imports the personal file once, with the retired shared file folded in, and keeps later deletions", () => {
    writeFileSync(
      legacy(),
      '[scripts]\nsetup = "install"\narchive = "clean"\n[git]\nremote = "upstream"\n',
    );
    writeFileSync(
      local(),
      '# personal comment\n[scripts]\nsetup = "local-install"\n',
    );
    const result = opSettingsResolve(repo);
    expect(result.effective.scripts).toMatchObject({
      setup: "local-install",
      archive: "clean",
    });
    expect(result.sources["scripts.archive"]).toBe("repo-local");
    // The import only reads: the file keeps its bytes and Git exclusions are not touched.
    expect(readFileSync(local(), "utf8")).toBe('# personal comment\n[scripts]\nsetup = "local-install"\n');
    expect(readFileSync(path.join(repo, ".git/info/exclude"), "utf8")).not.toContain("settings.local.toml");
    expect(existsSync(path.join(repo, ".gitignore"))).toBe(false);
    writeFileSync(
      legacy(),
      '[scripts]\narchive = "changed-on-another-branch"\n',
    );
    opSettingsWrite("repo-local", { scripts: { archive: null } }, repo);
    expect(
      (opSettingsResolve(repo).effective.scripts as Record<string, unknown>)
        .archive,
    ).toBeUndefined();
  });

  it("stores legacy repo writes in the repository layer without creating a file", () => {
    const result = opSettingsWrite(
      "repo",
      { scripts: { setup: "install" } },
      repo,
    );
    expect(result.path).toBe(opSettingsRead("repo-local", repo).path);
    expect(existsSync(legacy())).toBe(false);
    expect(existsSync(local())).toBe(false);
    expect(opSettingsRead("repo-local", repo).doc.scripts).toEqual({
      setup: "install",
    });
    expect(git("status", "--porcelain")).toBe("");
  });

  it("uses the same settings owner when a repository is opened through a symbolic alias", () => {
    const alias = path.join(root, "alias");
    symlinkSync(repo, alias, "dir");
    opSettingsWrite("repo-local", { git: { remote: "upstream" } }, alias);
    expect(opSettingsRead("repo-local", alias).path).toBe(
      opSettingsRead("repo-local", repo).path,
    );
  });

  it("inherits repository defaults with separate workspace overrides", () => {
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
    const worktree = path.join(root, "worktree");
    git("worktree", "add", "-qb", "test-worktree", worktree);
    opSettingsWrite("repo-local", { scripts: { setup: "from-main" } }, repo);
    expect(opSettingsRead("repo-local", worktree).path).toBe(opSettingsRead("repo-local", repo).path);
    opSettingsWrite(
      "workspace-local",
      { design: { directory: "personal" } },
      worktree,
    );
    expect(
      (
        opSettingsResolve(worktree, repo).effective.design as Record<
          string,
          unknown
        >
      ).directory,
    ).toBe("personal");
    expect(existsSync(path.join(worktree, ".zeros/settings.toml"))).toBe(false);
    expect(existsSync(local())).toBe(false);
  });

  it("never imports a tracked personal file, and keeps saving settings beside it", () => {
    writeFileSync(local(), '[scripts]\nsetup = "tracked-command"\n');
    git("add", ".zeros/settings.local.toml");
    opSettingsWrite("repo-local", { git: { remote: "x" } }, repo);
    const result = opSettingsResolve(repo);
    expect(result.effective.git).toMatchObject({ remote: "x" });
    expect(
      (result.effective.scripts as Record<string, unknown>).setup,
    ).toBeUndefined();
    expect(result.warnings.join(" ")).toMatch(/tracked/i);
    expect(readFileSync(local(), "utf8")).toContain("tracked-command");
  });

  it("saves without creating files or editing Git ignore rules", () => {
    writeFileSync(
      path.join(repo, ".gitignore"),
      "!.zeros/settings.local.toml\n",
    );
    const outside = path.join(root, "outside-exclude");
    writeFileSync(outside, "# Preserve this file\n");
    const exclude = path.join(repo, ".git/info/exclude");
    rmSync(exclude);
    symlinkSync(outside, exclude);
    opSettingsWrite("repo-local", { scripts: { setup: "install" } }, repo);
    expect(opSettingsRead("repo-local", repo).doc.scripts).toEqual({ setup: "install" });
    expect(readFileSync(outside, "utf8")).toBe("# Preserve this file\n");
    expect(readFileSync(path.join(repo, ".gitignore"), "utf8")).toBe("!.zeros/settings.local.toml\n");
    expect(existsSync(local())).toBe(false);
    expect(git("status", "--porcelain")).toBe("?? .gitignore\n");
  });

  it("does not import malformed inputs and retries at the next launch after repair", () => {
    writeFileSync(legacy(), "[scripts\n");
    expect(opSettingsResolve(repo).warnings.join(" ")).toMatch(/malformed/i);
    expect(existsSync(local())).toBe(false);
    writeFileSync(legacy(), '[scripts]\nsetup = "repaired"\n');
    resetLocalSettingsLayersForTesting();
    expect(
      (opSettingsResolve(repo).effective.scripts as Record<string, unknown>)
        .setup,
    ).toBe("repaired");
  });

  it("ignores the shared repo input while honoring personal workspace overrides", () => {
    const result = resolveSettings({
      user: { git: { remote: "user" } },
      repo: { git: { remote: "shared" } },
      repoLocal: { scripts: { setup: "local" } },
      workspaceLocal: { git: { remote: "worktree" } },
    });
    expect((result.effective.git as Record<string, unknown>).remote).toBe(
      "worktree",
    );
    expect((result.effective.scripts as Record<string, unknown>).setup).toBe(
      "local",
    );
  });

  it("never migrates the user settings file as a legacy repository file", () => {
    process.env.ZEROS_USER_SETTINGS_DIR = path.join(repo, ".zeros");
    writeFileSync(legacy(), '[scripts]\nsetup = "user-default"\n');
    const result = opSettingsResolve(repo);
    expect(result.sources["scripts.setup"]).toBe("user");
    expect(existsSync(local())).toBe(false);
  });

  it("keeps old worktree preferences outside repository defaults", () => {
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    );
    const worktree = path.join(root, "old-worktree");
    git("worktree", "add", "-qb", "old", worktree);
    mkdirSync(path.join(worktree, ".zeros"));
    writeFileSync(
      path.join(worktree, ".zeros/settings.local.toml"),
      'file_include_globs=[".env"]\n[git]\nremote="upstream"\n[prompts]\ngeneral="Keep tests focused"\n[mcp]\nservers=[{name="dormant",transport="stdio",command="old-unsupported-command"}]\n',
    );
    writeFileSync(local(), '[git]\nremote="origin"\n');
    const result = opSettingsResolve(repo);
    expect(result.effective.prompts).toBeUndefined();
    expect(opSettingsResolve(worktree).effective.prompts).toMatchObject({
      general: "Keep tests focused",
    });
    expect(result.effective.git).toMatchObject({ remote: "origin" });
    expect(result.effective.mcp).toBeUndefined();
    expect(result.effective.file_include_globs).toBeUndefined();
    expect(result.warnings.some((note) => note.includes("worktree"))).toBe(
      false,
    );
    opSettingsWrite("repo-local", { prompts: { general: null } }, repo);
    expect(opSettingsResolve(repo).effective.prompts).toBeUndefined();
  });

  describe("when the shared Git directory is not named .git", () => {
    // A separate Git directory forces the worktree-list fallback that can see another checkout's unfinished registry entry.
    const linkedWorktree = (): string => {
      const store = path.join(root, "store.git");
      const checkout = path.join(root, "separate");
      const linked = path.join(root, "linked");
      execFileSync("git", ["init", "-q", "--separate-git-dir", store, checkout], {
        stdio: "pipe",
      });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-qm",
          "initial",
        ],
        { cwd: checkout, stdio: "pipe" },
      );
      execFileSync("git", ["worktree", "add", "-qb", "linked", linked], {
        cwd: checkout,
        stdio: "pipe",
      });
      return linked;
    };

    const withFailingWorktreeListings = (
      count: number,
      stderr: string,
      read: () => void,
    ): number => {
      const bin = path.join(root, "bin");
      const budget = path.join(root, "listing-failures");
      const log = path.join(root, "listing-failure-log");
      const message = path.join(root, "listing-failure-stderr");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      mkdirSync(bin, { recursive: true });
      rmSync(log, { force: true });
      writeFileSync(budget, String(count));
      writeFileSync(message, `${stderr}\n`);
      writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh
if (
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -c|-C) shift 2 ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  [ "$1" = "worktree" ] && [ "$2" = "list" ]
); then
  BUDGET=$(cat ${JSON.stringify(budget)} 2>/dev/null || echo 0)
  if [ "$BUDGET" -gt 0 ] 2>/dev/null; then
    echo $((BUDGET - 1)) > ${JSON.stringify(budget)}
    echo injected >> ${JSON.stringify(log)}
    cat ${JSON.stringify(message)} >&2
    exit 128
  fi
fi
exec ${JSON.stringify(realGit)} "$@"
`,
      );
      chmodSync(path.join(bin, "git"), 0o755);
      const originalPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      try {
        read();
      } finally {
        process.env.PATH = originalPath;
        rmSync(budget, { force: true });
      }
      return existsSync(log)
        ? readFileSync(log, "utf8").split("\n").filter(Boolean).length
        : 0;
    };

    const halfWrittenEntry =
      "fatal: failed to read .git/worktrees/other/commondir: Undefined error: 0";

    it("retries a registry read that met another worktree's half-written entry", () => {
      const linked = linkedWorktree();
      const owner = personalRepoRoot(linked);
      expect(owner).not.toBe(path.resolve(linked));

      expect(
        withFailingWorktreeListings(2, halfWrittenEntry, () =>
          expect(personalRepoRoot(linked)).toBe(owner),
        ),
      ).toBe(2);
    });

    it("bounds that retry and never repeats an unrelated failure", () => {
      const linked = linkedWorktree();
      expect(
        withFailingWorktreeListings(3, halfWrittenEntry, () =>
          expect(personalRepoRoot(linked)).toBe(path.resolve(linked)),
        ),
      ).toBe(3);
      expect(
        withFailingWorktreeListings(2, "fatal: not a git repository", () =>
          expect(personalRepoRoot(linked)).toBe(path.resolve(linked)),
        ),
      ).toBe(1);
    });
  });
});
