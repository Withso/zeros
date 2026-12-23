import { chmodSync, mkdirSync, readdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostSandboxDenied } from "../sandbox-paths";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function home() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "zeros-sandbox-paths-")));
  roots.push(root);
  const dir = path.join(root, "home");
  for (const folder of [".zeros-host", ".zeros-cli-dev", ".zeros-local", "zeros", ".ssh", ".local/share/zeros-local-a", ".local/share/zeros",
    ".local/share/other", ".cache/zeros", ".config/gh", "Library/Application Support/com.zeros.beta", "Library/Application Support/com.apple.x"])
    mkdirSync(path.join(dir, folder), { recursive: true });
  for (const file of ["id_ed25519", "id_ed25519.pub", "known_hosts", "known_hosts.old", "config", "authorized_keys"])
    writeFileSync(path.join(dir, ".ssh", file), "");
  touch(dir, ".codex/auth.json", ".cursor/sdk/auth.json", ".cursor/auth.json", ".config/cursor/auth.json", ".gemini/antigravity-cli/antigravity-oauth-token", ".gemini/oauth_creds.json", ".gemini/gemini-credentials.json", ".claude/.credentials.json", ".claude.json", ".local/share/opencode/opencode.db", ".aws/credentials",
    ".azure/x", ".config/gcloud/x", ".gnupg/x", ".vault-token", ".terraformrc", ".terraform.d/credentials.tfrc.json",
    ".git-credentials", ".netrc");
  const profile = path.join(root, "profile");
  mkdirSync(profile);
  return { root, home: dir, profile };
}

function touch(dir: string, ...files: string[]) {
  for (const file of files) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), "");
  }
}

describe("hostSandboxDenied", () => {
  it("hides the profile, Zeros data, provider logins and the account's credentials, but not a repository or a public key", () => {
    const { home: dir, profile } = home();
    const denied = hostSandboxDenied(profile, {}, dir, "linux");
    const inHome = (...parts: string[]) => path.join(dir, ...parts);
    expect(denied).toEqual(expect.arrayContaining([
      profile, inHome(".zeros-host"), inHome(".zeros-cli-dev"), inHome(".zeros-local"),
      inHome(".local/share/zeros-local-a"), inHome(".local/share/zeros"), inHome(".cache/zeros"),
      inHome(".codex/auth.json"), inHome(".claude/.credentials.json"), inHome(".claude.json"), inHome(".local/share/opencode/opencode.db"),
      inHome(".cursor/sdk/auth.json"), inHome(".cursor/auth.json"), inHome(".config/cursor/auth.json"), inHome(".gemini/antigravity-cli/antigravity-oauth-token"), inHome(".gemini/oauth_creds.json"), inHome(".gemini/gemini-credentials.json"), inHome(".aws"), inHome(".azure"), inHome(".config/gcloud"), inHome(".gnupg"), inHome(".vault-token"), inHome(".terraformrc"),
      inHome(".terraform.d/credentials.tfrc.json"), inHome(".config/gh"), inHome(".git-credentials"), inHome(".netrc"),
      inHome(".ssh/id_ed25519"), inHome(".ssh/config"), inHome(".ssh/authorized_keys"),
    ]));
    // The agents' own folders beside a saved login stay visible.
    for (const kept of [inHome(".cursor"), inHome(".cursor/sdk"), inHome(".config/cursor"), inHome(".gemini"), inHome("zeros"), inHome(".local/share/other"), inHome(".ssh"), inHome(".ssh/id_ed25519.pub"),
      inHome(".ssh/known_hosts"), inHome(".ssh/known_hosts.old"), dir])
      expect(denied).not.toContain(kept);
  });

  it("follows the providers' own folders and the platform's app data", () => {
    const { root, home: dir, profile } = home();
    const env = { CODEX_HOME: path.join(root, "codex"), CLAUDE_CONFIG_DIR: path.join(root, "claude"), XDG_DATA_HOME: path.join(root, "xdg") };
    touch(root, "codex/auth.json", "claude/.credentials.json", "claude/.claude.json", "xdg/opencode/opencode.db");
    expect(hostSandboxDenied(profile, env, dir, "linux")).toEqual(expect.arrayContaining([
      path.join(root, "codex", "auth.json"), path.join(root, "claude", ".credentials.json"), path.join(root, "claude", ".claude.json"),
      path.join(root, "xdg", "opencode", "opencode.db"),
    ]));
    const mac = hostSandboxDenied(profile, {}, dir, "darwin");
    expect(mac).toContain(path.join(dir, "Library/Application Support/com.zeros.beta"));
    expect(mac).not.toContain(path.join(dir, "Library/Application Support/com.apple.x"));
    mkdirSync(path.join(root, "appdata", "com.zeros"), { recursive: true });
    mkdirSync(path.join(root, "appdata", "Cursor"));
    expect(hostSandboxDenied(profile, { APPDATA: path.join(root, "appdata") }, dir, "win32")).toEqual(expect.arrayContaining([
      path.join(root, "appdata", "com.zeros"), path.join(root, "appdata", "Cursor", "auth.json")]));
  });

  it("lists a login that doesn't exist yet, once for each missing folder, and never a shared folder", () => {
    const { home: dir, profile } = home();
    rmSync(path.join(dir, ".config"), { recursive: true });
    rmSync(path.join(dir, ".netrc"));
    rmSync(path.join(dir, ".claude"), { recursive: true });
    rmSync(path.join(dir, ".local", "share", "opencode"), { recursive: true });
    const denied = hostSandboxDenied(profile, {}, dir, "linux");
    // Missing alone under its first missing folder: listed as it is.
    expect(denied).toEqual(expect.arrayContaining([path.join(dir, ".netrc"), path.join(dir, ".claude", ".credentials.json")]));
    // Three OpenCode files under one missing folder of its own: that folder.
    expect(denied).toContain(path.join(dir, ".local", "share", "opencode"));
    expect(denied).not.toContain(path.join(dir, ".local", "share", "opencode", "opencode.db"));
    // Two under a missing ~/.config, which other programs share: only the first.
    expect(denied).toContain(path.join(dir, ".config", "gcloud"));
    expect(denied).not.toContain(path.join(dir, ".config", "gh"));
    expect(denied).not.toContain(path.join(dir, ".config"));
  });

  it("leaves out a path that can't exist, because a file stands where its folder would be", () => {
    const { home: dir, profile } = home();
    rmSync(path.join(dir, ".claude"), { recursive: true });
    writeFileSync(path.join(dir, ".claude"), "");
    expect(hostSandboxDenied(profile, {}, dir, "linux")).not.toContain(path.join(dir, ".claude", ".credentials.json"));
  });

  // Creating a symbolic link needs a privilege Windows doesn't give a test by default.
  it.skipIf(process.platform === "win32")("lists a linked path in both forms, so a command can't name the other one", () => {
    const { root, home: dir } = home();
    mkdirSync(path.join(root, "real-profile"));
    symlinkSync(path.join(root, "real-profile"), path.join(root, "linked-profile"));
    writeFileSync(path.join(root, "netrc"), "");
    rmSync(path.join(dir, ".netrc"));
    symlinkSync(path.join(root, "netrc"), path.join(dir, ".netrc"));
    const denied = hostSandboxDenied(path.join(root, "linked-profile"), {}, dir, "linux");
    expect(denied).toEqual(expect.arrayContaining([path.join(root, "linked-profile"), path.join(root, "real-profile"),
      path.join(dir, ".netrc"), path.join(root, "netrc")]));
  });

  // Windows has no mode bits to make a folder unreadable.
  it.skipIf(process.platform === "win32")("hides all of an ssh folder it can't list", ({ skip }) => {
    const { home: dir, profile } = home();
    const ssh = path.join(dir, ".ssh");
    chmodSync(ssh, 0o000);
    try {
      // An account that may read any folder (root, or one with CAP_DAC_OVERRIDE) still lists it.
      try { readdirSync(ssh); skip(); } catch { /* unreadable, as intended */ }
      expect(hostSandboxDenied(profile, {}, dir, "linux")).toContain(ssh);
    } finally {
      chmodSync(ssh, 0o700);
    }
  });
});
