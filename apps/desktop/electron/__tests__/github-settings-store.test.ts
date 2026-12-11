import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
