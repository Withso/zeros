import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  GITHUB_SETTINGS_FILE,
  GithubSettingsUnreadableError,
  githubSettingsPath,
  readGithubSettings,
  resetGithubSettings,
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

it("reports a damaged file it never read, without bringing back settings.toml or writing over it", () => {
  writeFileSync(path.join(userDir, "settings.toml"), userToml);
  writeFileSync(githubSettingsPath(), "{");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(() => readGithubSettings()).toThrow(GithubSettingsUnreadableError);
  expect(() => readGithubSettings()).toThrow("This Mac's GitHub settings could not be read (not valid JSON)");
  expect(() => writeGithubSettings({ auth_method: "pat" })).toThrow(GithubSettingsUnreadableError);
  expect(readFileSync(githubSettingsPath(), "utf8")).toBe("{");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]?.[0])).not.toContain(`remove ${GITHUB_SETTINGS_FILE}`);
});

it("logs a remedy for a damaged file that cannot bring back a disconnected gh CLI login", () => {
  // settings.toml predates the disconnection that the damaged file held.
  writeFileSync(path.join(userDir, "settings.toml"), '[github]\nauth_method = "gh-cli"\n');
  writeFileSync(githubSettingsPath(), "{");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(() => readGithubSettings()).toThrow(GithubSettingsUnreadableError);
  const line = String(warn.mock.calls[0]?.[0]);
  expect(line).toContain(`replace that file with one containing `);
  // Follow the logged remedy, then launch again.
  const replacement = /containing (\{.*?\}\}), which/.exec(line)?.[1];
  expect(replacement).toBeDefined();
  writeFileSync(githubSettingsPath(), replacement as string);
  resetGithubSettingsStoreForTesting();
  const settings = readGithubSettings();
  expect(settings.disconnected_at).toEqual(expect.any(String));
  expect(settings.auth_method).toBeUndefined();
});

it("keeps the last choices it read when the file later becomes unreadable, so a disconnected gh CLI stays disconnected", () => {
  const disconnected = { auth_method: "gh-cli", disconnected_at: "2026-12-01T00:00:00.000Z", agent_credentials: "own" };
  writeGithubSettings(disconnected);
  expect(readGithubSettings()).toEqual(disconnected);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  writeFileSync(githubSettingsPath(), "{");
  expect(readGithubSettings()).toEqual(disconnected);
  expect(readGithubSettings()).toEqual(disconnected);
  expect(warn).toHaveBeenCalledTimes(1);
  // A change is made to the choices it knows, not to an empty set.
  writeGithubSettings({ auth_method: "pat" });
  expect(readGithubSettings()).toEqual({ ...disconnected, auth_method: "pat" });
  // Recovered: the next failure is logged again.
  writeFileSync(githubSettingsPath(), "[]");
  expect(readGithubSettings()).toEqual({ ...disconnected, auth_method: "pat" });
  expect(warn).toHaveBeenCalledTimes(2);
});

it("keeps an imported value the file could not hold in memory, and never saves what a read would refuse", () => {
  const long = "x".repeat(65_536);
  writeFileSync(path.join(userDir, "settings.toml"), `[github]\nauth_method = "gh-cli"\ndisconnected_at = "${long}"\n`);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const expected = { auth_method: "gh-cli", disconnected_at: long };
  expect(readGithubSettings()).toEqual(expected);
  expect(readGithubSettings()).toEqual(expected);
  expect(existsSync(githubSettingsPath())).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]?.[0])).toContain("too large");
  resetGithubSettingsStoreForTesting();
  expect(readGithubSettings()).toEqual(expected);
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
  expect(() => readGithubSettings()).toThrow(GithubSettingsUnreadableError);
  expect(warn).toHaveBeenCalledTimes(1);
});

it("logs a fixed category, never the file's text, when the file is unreadable", () => {
  writeFileSync(githubSettingsPath(), "NONSECRET_SENTINEL");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let failure: unknown;
  try {
    readGithubSettings();
  } catch (error) {
    failure = error;
  }
  expect(String(failure)).not.toContain("NONSECRET_SENTINEL");
  expect(JSON.stringify(warn.mock.calls)).not.toContain("NONSECRET_SENTINEL");
  expect(String(warn.mock.calls[0]?.[0])).toContain("not valid JSON");
});

const wrongShapes = [
  { version: 1, imported: true, github: null },
  { version: 1, imported: true },
  { version: 1, imported: true, github: [] },
  { version: 1, imported: true, github: { auth_method: "pat", disconnected_at: 1 } },
  { version: 1, imported: true, github: { agent_credentials: null } },
  { version: 1, imported: "yes", github: {} },
  { version: 1, imported: true, github: {}, cleared: "disconnected_at" },
];

it.each(wrongShapes)("reads a wrong shape it never read before as unreadable, not as no choices: %j", (shape) => {
  writeFileSync(githubSettingsPath(), JSON.stringify(shape));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(() => readGithubSettings()).toThrow("This Mac's GitHub settings could not be read (unrecognized format)");
  expect(warn).toHaveBeenCalledTimes(1);
});

it.each(wrongShapes)("keeps the last choices read when the file takes a wrong shape: %j", (shape) => {
  const disconnected = { auth_method: "gh-cli", disconnected_at: "2026-12-01T00:00:00.000Z" };
  writeGithubSettings(disconnected);
  expect(readGithubSettings()).toEqual(disconnected);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  writeFileSync(githubSettingsPath(), JSON.stringify(shape));
  expect(readGithubSettings()).toEqual(disconnected);
});

it("resets a damaged file: keeps a copy of it, starts fresh with the gh CLI disconnected, and never copies settings.toml back (D67)", () => {
  writeFileSync(path.join(userDir, "settings.toml"), userToml);
  writeFileSync(githubSettingsPath(), "{");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(() => readGithubSettings()).toThrow(GithubSettingsUnreadableError);

  const now = new Date("2026-12-12T10:20:30.400Z");
  expect(resetGithubSettings(githubSettingsPath(), now)).toBe("reset");
  const kept = path.join(dataDir, `${GITHUB_SETTINGS_FILE}.damaged-2026-12-12T10-20-30-400Z`);
  expect(readFileSync(kept, "utf8")).toBe("{");
  expect(readGithubSettings()).toEqual({ disconnected_at: now.toISOString() });
  resetGithubSettingsStoreForTesting();
  expect(readGithubSettings()).toEqual({ disconnected_at: now.toISOString() });
  writeGithubSettings({ auth_method: "github-app" });
  expect(readGithubSettings()).toEqual({ auth_method: "github-app", disconnected_at: now.toISOString() });
});

it("leaves a file that reads again alone instead of resetting it", () => {
  writeGithubSettings({ auth_method: "pat" });
  expect(resetGithubSettings()).toBe("readable");
  expect(readGithubSettings()).toEqual({ auth_method: "pat" });
  expect(readdirSync(dataDir).filter((name) => name.includes(".damaged-"))).toEqual([]);
});
