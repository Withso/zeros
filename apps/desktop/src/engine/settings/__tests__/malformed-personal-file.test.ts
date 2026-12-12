import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { opSettingsRead, opSettingsResolve, opSettingsWrite, opSettingsWriteRaw } from "../ops";
import { setupFreshSettingsDb } from "./helpers/fresh-settings-db";

setupFreshSettingsDb();

const malformed = 'settings_version = 2\n[git\nremote = "origin"\n';
const replacement = 'settings_version = 2\n# repaired\n[git]\nremote = "upstream"\n';
const git = (root: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
const write = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/**
 * Settings live in zeros.db: a broken personal file is reported and left as it is, and never blocks a save of values
 * zeros.db holds. A save that changes the file's own values (MCP servers, literal env values) is refused instead.
 */
describe("a malformed or unsafe personal settings file", () => {
  let dir: string;
  let repo: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "zeros-settings-repair-"));
    repo = path.join(dir, "repo");
    mkdirSync(repo);
    vi.stubEnv("ZEROS_USER_SETTINGS_DIR", path.join(dir, "user"));
    git(repo, "init", "-q");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["repo", "repo-local", "workspace-local"] as const)(
    "is reported while %s saves and replacements go to the database",
    (layer) => {
      const file = path.join(repo, ".zeros/settings.local.toml");
      write(file, malformed);
      expect(opSettingsResolve(repo).warnings.join(" ")).toMatch(/malformed/);
      opSettingsWrite(layer, { git: { remote: "upstream" } }, repo);
      expect(opSettingsRead(layer, repo).doc).toEqual({ git: { remote: "upstream" } });
      opSettingsWriteRaw(layer, '[git]\nremote = "fork"\n', repo);
      expect(opSettingsRead(layer, repo).doc).toEqual({ git: { remote: "fork" } });
      expect(readFileSync(file, "utf8")).toBe(malformed);
    },
  );

  it("is reported by settings.read beside the values zeros.db holds", () => {
    write(path.join(repo, ".zeros/settings.local.toml"), malformed);
    opSettingsWrite("repo-local", { git: { remote: "upstream" } }, repo);
    const read = opSettingsRead("repo-local", repo);
    expect(read.doc).toEqual({ git: { remote: "upstream" } });
    expect(read.error).toBeUndefined();
    expect(read.fileError).toEqual(expect.any(String));
  });

  it.each([
    [malformed, /invalid TOML/],
    ["settings_version = 999\n", /Unsupported settings_version/],
  ] as const)("rejects an invalid replacement (%s)", (text, error) => {
    opSettingsWriteRaw("repo-local", replacement, repo);
    expect(() => opSettingsWriteRaw("repo-local", text, repo)).toThrow(error);
    expect(opSettingsRead("repo-local", repo).doc).toEqual({ git: { remote: "upstream" } });
  });

  it("does not import a tracked personal file and leaves it untouched", () => {
    const file = path.join(repo, ".zeros/settings.local.toml");
    write(file, '[scripts]\nsetup = "tracked-command"\n');
    git(repo, "add", "--", file);
    expect(opSettingsResolve(repo).warnings.join(" ")).toMatch(/tracked by Git/);
    opSettingsWriteRaw("repo-local", replacement, repo);
    expect(opSettingsResolve(repo).effective.scripts).toEqual({});
    expect(readFileSync(file, "utf8")).toBe('[scripts]\nsetup = "tracked-command"\n');
  });

  it("does not follow a symbolic link at the settings directory", () => {
    const outside = path.join(dir, "outside");
    write(path.join(outside, "settings.local.toml"), '[scripts]\nsetup = "outside"\n');
    symlinkSync(outside, path.join(repo, ".zeros"), "dir");
    expect(opSettingsResolve(repo).effective.scripts).toEqual({});
    opSettingsWrite("repo-local", { scripts: { setup: "inside" } }, repo);
    expect(opSettingsResolve(repo).effective.scripts).toEqual({ setup: "inside" });
    expect(readFileSync(path.join(outside, "settings.local.toml"), "utf8")).toBe('[scripts]\nsetup = "outside"\n');
  });
});
