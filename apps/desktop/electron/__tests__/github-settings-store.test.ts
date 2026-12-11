import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({ failRenames: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (fsHooks.failRenames > 0 && to.endsWith("github-settings.json")) {
        fsHooks.failRenames -= 1;
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      actual.renameSync(from, to);
    },
  };
});
import {
  githubSettingsPath,
  readGithubSettings,
  resetGithubSettingsStoreForTesting,
  writeGithubSettings,
} from "../github-settings-store";

let dataDir: string;
let userDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "zeros-github-settings-data-"));
  userDir = mkdtempSync(path.join(tmpdir(), "zeros-github-settings-user-"));
  vi.stubEnv("ZEROS_DATA_DIR", dataDir);
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", userDir);
  resetGithubSettingsStoreForTesting();
});

afterEach(() => {
  fsHooks.failRenames = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(userDir, { recursive: true, force: true });
});

const userToml = '[github]\nauth_method = "pat"\nagent_credentials = "own"\n[git]\nremote = "origin"\n';

it("copies the GitHub choices from settings.toml once and never changes that file", () => {
  writeFileSync(path.join(userDir, "settings.toml"), userToml);
  expect(readGithubSettings()).toEqual({ auth_method: "pat", agent_credentials: "own" });
  writeGithubSettings({ auth_method: "github-app", agent_credentials: null });
  writeFileSync(path.join(userDir, "settings.toml"), '[github]\nauth_method = "gh-cli"\n');
  resetGithubSettingsStoreForTesting();
  expect(readGithubSettings()).toEqual({ auth_method: "github-app" });
  expect(readFileSync(path.join(userDir, "settings.toml"), "utf8")).toBe('[github]\nauth_method = "gh-cli"\n');
});

it("retries a malformed settings.toml at the next launch", () => {
  writeFileSync(path.join(userDir, "settings.toml"), "[github\n");
  expect(readGithubSettings()).toEqual({});
  writeFileSync(path.join(userDir, "settings.toml"), userToml);
  resetGithubSettingsStoreForTesting();
  expect(readGithubSettings()).toEqual({ auth_method: "pat", agent_credentials: "own" });
});

it("lets managed policy override this Mac's choice", () => {
  writeGithubSettings({ auth_method: "pat", disconnected_at: "2026-12-01T00:00:00.000Z" });
  writeFileSync(path.join(userDir, "settings.managed.toml"), '[github]\nauth_method = "github-app"\n');
  expect(readGithubSettings()).toEqual({ auth_method: "github-app", disconnected_at: "2026-12-01T00:00:00.000Z" });
});

it("reads a damaged file as no choices without bringing back settings.toml", () => {
  writeFileSync(path.join(userDir, "settings.toml"), userToml);
  writeFileSync(githubSettingsPath(), "{");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(readGithubSettings()).toEqual({});
  warn.mockRestore();
});

it("keeps the copied choices when saving the copy fails, and saves them on a later read", () => {
  writeFileSync(path.join(userDir, "settings.toml"), '[github]\nauth_method = "gh-cli"\ndisconnected_at = "2026-12-01T00:00:00.000Z"\n');
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  fsHooks.failRenames = 1;
  const expected = { auth_method: "gh-cli", disconnected_at: "2026-12-01T00:00:00.000Z" };
  expect(readGithubSettings()).toEqual(expected);
  // The second read no longer sees an empty file: the disconnection marker stays.
  expect(readGithubSettings()).toEqual(expected);
  expect(JSON.parse(readFileSync(githubSettingsPath(), "utf8"))).toMatchObject({ imported: true, github: expected });
  expect(warn).toHaveBeenCalledTimes(1);
});

it("keeps a choice removed while settings.toml is malformed from coming back once it is fixed", () => {
  writeFileSync(path.join(userDir, "settings.toml"), "[github\n");
  expect(readGithubSettings()).toEqual({});
  writeGithubSettings({ auth_method: "gh-cli", disconnected_at: null });
  writeFileSync(path.join(userDir, "settings.toml"), '[github]\ndisconnected_at = "2026-12-01T00:00:00.000Z"\nagent_credentials = "own"\n');
  resetGithubSettingsStoreForTesting();
  expect(readGithubSettings()).toEqual({ auth_method: "gh-cli", agent_credentials: "own" });
  expect(JSON.parse(readFileSync(githubSettingsPath(), "utf8"))).not.toHaveProperty("cleared");
});

it("does not follow a symbolic link in place of its file", () => {
  const other = path.join(dataDir, "other.json");
  writeFileSync(other, JSON.stringify({ version: 1, imported: true, github: { auth_method: "pat" } }));
  symlinkSync(other, githubSettingsPath());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(readGithubSettings()).toEqual({});
  expect(warn).toHaveBeenCalledTimes(1);
});

it("logs a fixed category, never the file's text, when the file is unreadable", () => {
  writeFileSync(githubSettingsPath(), "NONSECRET_SENTINEL");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(readGithubSettings()).toEqual({});
  expect(JSON.stringify(warn.mock.calls)).not.toContain("NONSECRET_SENTINEL");
  expect(String(warn.mock.calls[0]?.[0])).toContain("not valid JSON");
});
