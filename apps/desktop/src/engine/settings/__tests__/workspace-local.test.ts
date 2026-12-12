import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  linkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  opSettingsRead,
  opSettingsResolve,
  opSettingsWrite,
  opSettingsWriteRaw,
} from "../ops";
import { startSettingsWatcher } from "../watch";
import { setupFreshSettingsDb } from "./helpers/fresh-settings-db";

setupFreshSettingsDb();

describe("personal workspace overrides", () => {
  let root: string, repo: string, first: string, second: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  const file = (cwd: string) =>
    path.join(
      cwd,
      cwd === repo ? ".zeros/settings.local.toml" : ".zeros/settings.toml",
    );
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "zeros-workspace-settings-"));
    repo = path.join(root, "repo");
    first = path.join(root, "first");
    second = path.join(root, "second");
    mkdirSync(repo);
    process.env.ZEROS_USER_SETTINGS_DIR = path.join(root, "user");
    git(repo, "init", "-q");
    git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    );
    git(repo, "worktree", "add", "-qb", "first", first);
    git(repo, "worktree", "add", "-qb", "second", second);
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });

  it("imports existing private workspace overrides without moving or changing the file", () => {
    const legacy = path.join(first, ".zeros/settings.local.toml");
    mkdirSync(path.dirname(legacy), { recursive: true });
    const contents =
      '# personal workspace override\n[prompts]\ngeneral="Only first"\n';
    writeFileSync(legacy, contents);
    expect(opSettingsRead("workspace-local", first).doc).toEqual({ prompts: { general: "Only first" } });
    expect(readFileSync(legacy, "utf8")).toBe(contents);
    expect(() => readFileSync(file(first))).toThrow();
  });

  it("validates Design paths on structured and raw saves without changing prior settings", () => {
    opSettingsWrite("repo-local", { design: { directory: "Design" } }, repo);
    const stored = () => JSON.stringify(opSettingsRead("repo-local", repo).doc);
    const before = stored();
    mkdirSync(path.join(root, "outside"));
    symlinkSync(path.join(root, "outside"), path.join(repo, "linked"));
    expect(() =>
      opSettingsWrite(
        "repo-local",
        { design: { directory: "linked/design" } },
        repo,
      ),
    ).toThrow();
    expect(() =>
      opSettingsWriteRaw(
        "repo-local",
        '[design]\ndirectory="../outside"\n',
        repo,
      ),
    ).toThrow();
    expect(() =>
      opSettingsWriteRaw(
        "repo-local",
        '[design]\ndirectory_id="design_missing"\n',
        repo,
      ),
    ).toThrow();
    expect(stored()).toBe(before);
    writeFileSync(
      path.join(root, "registry.toml"),
      "version=1\n[directories]\n",
    );
    mkdirSync(path.join(repo, ".zeros"), { recursive: true });
    linkSync(
      path.join(root, "registry.toml"),
      path.join(repo, ".zeros/design-dir.toml"),
    );
    expect(() =>
      opSettingsWrite("repo-local", { design: { directory: "Design" } }, repo),
    ).toThrow();
    expect(stored()).toBe(before);
  });

  it("preserves unsupported and account fields while excluding their effects", () => {
    opSettingsWriteRaw(
      "repo-local",
      '# retain my notes\nfuture=true\n[git]\nremote="fork"\nfuture=true\n[github]\naccount="personal"\n',
      repo,
    );
    opSettingsWrite("repo-local", { scripts: { setup: "install" } }, repo);
    expect(opSettingsRead("repo-local", repo).doc).toMatchObject({
      future: true,
      github: { account: "personal" },
    });
    const effective = opSettingsResolve(repo).effective;
    expect(effective).not.toHaveProperty("future");
    expect(effective).not.toHaveProperty("github.account");
    expect(effective).not.toHaveProperty("git.future");
    expect(effective).toMatchObject({
      git: { remote: "fork" },
      scripts: { setup: "install" },
    });
  });

  it("uses the local filename when a branch still tracks legacy shared settings.toml", () => {
    mkdirSync(path.dirname(file(first)), { recursive: true });
    writeFileSync(
      file(first),
      '[prompts]\ngeneral="Old shared branch value"\n',
    );
    git(first, "add", ".zeros/settings.toml");
    git(
      first,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "legacy settings",
    );
    const result = opSettingsWrite(
      "workspace-local",
      { prompts: { general: "Private override" } },
      first,
    );
    expect(result.path).toBe(opSettingsRead("workspace-local", first).path);
    expect(opSettingsResolve(first).effective.prompts).toMatchObject({
      general: "Private override",
    });
    expect(readFileSync(file(first), "utf8")).toContain(
      "Old shared branch value",
    );
    expect(git(first, "status", "--porcelain")).toBe("");
  });

  it("does not overwrite either private file if both workspace filenames exist", () => {
    mkdirSync(path.dirname(file(first)), { recursive: true });
    const legacy = path.join(first, ".zeros/settings.local.toml");
    writeFileSync(legacy, "# older overrides\n");
    writeFileSync(file(first), "# newer overrides\n");
    expect(opSettingsResolve(first).warnings.join(" ")).toMatch(/both/i);
    expect(readFileSync(legacy, "utf8")).toBe("# older overrides\n");
    expect(readFileSync(file(first), "utf8")).toBe("# newer overrides\n");
  });

  it("keeps writes in their workspace and inherits future changes to repo defaults", () => {
    opSettingsWrite("user", { prompts: { general: "User instructions" } });
    opSettingsWrite(
      "repo-local",
      { git: { remote: "origin" }, scripts: { setup: "install" } },
      repo,
    );
    const before = opSettingsRead("repo-local", repo).doc;
    const saved = opSettingsWrite(
      "workspace-local",
      { git: { remote: "upstream" } },
      first,
    );
    expect(saved.path).toBe(opSettingsRead("workspace-local", first).path);
    expect(saved.path).not.toBe(opSettingsRead("repo-local", repo).path);
    expect(opSettingsRead("repo-local", repo).doc).toEqual(before);
    expect(opSettingsResolve(first).effective).toMatchObject({
      git: { remote: "upstream" },
      scripts: { setup: "install" },
      prompts: { general: "User instructions" },
    });
    expect(opSettingsResolve(first).sources["git.remote"]).toBe(
      "workspace-local",
    );
    expect(opSettingsResolve(second).effective.git).toMatchObject({
      remote: "origin",
    });
    opSettingsWrite("repo-local", { scripts: { setup: "new-install" } }, repo);
    expect(opSettingsResolve(first).effective.scripts).toMatchObject({
      setup: "new-install",
    });
    expect(git(first, "status", "--porcelain")).toBe("");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("leaves preexisting worktree values in place during repository migration", () => {
    mkdirSync(path.dirname(file(first)), { recursive: true });
    writeFileSync(
      file(first),
      '# workspace only\n[prompts]\ngeneral="Only first"\n',
    );
    opSettingsWrite("repo-local", { git: { remote: "origin" } }, repo);
    expect(opSettingsResolve(repo).effective.prompts).toBeUndefined();
    expect(opSettingsResolve(second).effective.prompts).toBeUndefined();
    expect(opSettingsResolve(first).effective.prompts).toMatchObject({
      general: "Only first",
    });
    expect(readFileSync(file(first), "utf8")).toContain("# workspace only");
  });

  it("resolves hand edits from a workspace subdirectory and raw writes retain that owner", () => {
    opSettingsWrite("repo-local", { git: { remote: "origin" } }, repo);
    mkdirSync(path.join(first, "src"));
    opSettingsWriteRaw(
      "workspace-local",
      '[git]\nremote="fork"\n',
      path.join(first, "src"),
    );
    expect(opSettingsRead("workspace-local", path.join(first, "src")).path).toBe(
      opSettingsRead("workspace-local", first).path,
    );
    expect(opSettingsRead("repo-local", first).path).toBe(opSettingsRead("repo-local", repo).path);
    expect(
      opSettingsResolve(path.join(first, "src")).effective.git,
    ).toMatchObject({ remote: "fork" });
    expect(opSettingsResolve(repo).effective.git).toMatchObject({
      remote: "origin",
    });
  });

  it("saves workspace overrides without creating files the checkout's ignore rules would expose", () => {
    opSettingsWrite("repo-local", { design: { directory: "design" } }, repo);
    writeFileSync(path.join(first, ".gitignore"), "!.zeros/settings.toml\n");
    // The Design directory menu's workspace selection lives in zeros.db, so no file is written.
    opSettingsWrite("workspace-local", { design: { directory: "fork" } }, first);
    expect(opSettingsResolve(first).effective.design).toMatchObject({ directory: "fork" });
    expect(git(first, "status", "--porcelain")).toBe("?? .gitignore\n");
    expect(opSettingsResolve(repo).effective.design).toMatchObject({
      directory: "design",
    });
  });

  it("watches exact workspace files and prunes removed workspace owners", async () => {
    opSettingsWrite("repo-local", { git: { remote: "origin" } }, repo);
    mkdirSync(path.dirname(file(first)), { recursive: true });
    writeFileSync(file(first), "# initial\n");
    let roots = [repo, first];
    const changed: string[] = [];
    const watcher = startSettingsWatcher(
      () => roots,
      (paths) => changed.push(...paths),
      { pollIntervalMs: 10 },
    );
    try {
      writeFileSync(file(first), '[prompts]\ngeneral="First"\n');
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(changed).toEqual([file(first)]);
      roots = [repo];
      await new Promise((resolve) => setTimeout(resolve, 40));
      writeFileSync(file(first), '[prompts]\ngeneral="Removed"\n');
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(changed).toEqual([file(first)]);
    } finally {
      watcher.stop();
    }
  });
});
