import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

const probes = vi.hoisted(() => ({ fetchRemote: 0, detectRemote: [] as Array<{ offline?: boolean } | undefined>, readdirs: [] as string[], seeds: [] as string[] }));
// seedWorktreeFiles resolves files-to-copy before anything else, so this counts every seeding attempt.
vi.mock("../../git/files-to-copy", async importOriginal => {
  const actual = await importOriginal<typeof import("../../git/files-to-copy")>();
  return {
    ...actual,
    resolveFilesToCopy: (...args: Parameters<typeof actual.resolveFilesToCopy>) => {
      probes.seeds.push(String(args[0]));
      return actual.resolveFilesToCopy(...args);
    },
  };
});
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = ((target: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) => {
    probes.readdirs.push(String(target));
    return (actual.readdir as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof actual.readdir;
  return { ...actual, default: { ...actual, readdir }, readdir };
});
vi.mock("../../git/default-branch", async importOriginal => {
  const actual = await importOriginal<typeof import("../../git/default-branch")>();
  return {
    ...actual,
    fetchRemote: (...args: Parameters<typeof actual.fetchRemote>) => {
      probes.fetchRemote += 1;
      return actual.fetchRemote(...args);
    },
    detectRemoteDefaultBranch: (...args: Parameters<typeof actual.detectRemoteDefaultBranch>) => {
      probes.detectRemote.push(args[2]);
      return actual.detectRemoteDefaultBranch(...args);
    },
  };
});

import { createHash, randomUUID } from "node:crypto";
import { CLAUDE_HOST_ENV } from "../../agents/adapters/claude-sdk/host-sandbox";
import { deleteChat, upsertChat as upsertEngineChat, getChat, updateChatProviderIdentity } from "../../db/chats";
import { openZerosDb } from "../../db/database";
import { beginWorkspaceLifecycle, getWorkspaceById, getWorkspaceLifecycle, setWorkspaceMeta, type WorkspaceLifecycleJournal } from "../../git/state";
import type { Workspace } from "../../git/types";
import { gitProcessOptions } from "../../git/git-process-options";
import { runFile, runGitProbeSync } from "../../git/git-exec";
import { hostGitEnvironment, setHostGitEnvironment } from "../../git/host-git-environment";
import { createWorkspace, HOST_OPERATION_META_KEY } from "../../git/worktree";
import { opSettingsWrite } from "../../settings/ops";
import { RealHostEnginePort, HostEnginePortError, hostChatBindings, hostChatChoices, hostRepositorySlug } from "../engine-port";
import type { ProviderBinding } from "@zeros/protocol/identities";
import { HostControllers } from "../controllers";
import { devAgentLogin } from "../dev-agent-login";
import { generateDeviceKey } from "../device-keys";
import { HostTranscript } from "../transcript";
import { HostTextTurns } from "../text-turns";
import { HostTerminals } from "../terminals";
import type { LinkDriver } from "../agent-link-sign-in";
import { HostSignIns } from "../agent-sign-in";
import { FIXTURE_EDIT_CONTENT } from "../fixture-provider";

/** What the adapter does for a create: reserve a native id, then create exactly it. */
function createVia(port: RealHostEnginePort, repositoryId: string, extra: { agentId?: string; baseBranch?: string } = {}) {
  return port.createWorkspace({ operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId: port.allocateNativeWorkspaceId("task"), repositoryId, ...extra });
}
import { HostRepositories, HostRepositoryError } from "../repositories";
import { hostProfileEnv, hostProfileLayout, hostStateDbFile } from "../profile";
import { openHostProfile, type OpenHostProfile } from "../start";
import { HostWorkspaceBindings } from "../bindings";
import { acquireHostProfileLock, HostProfileBusyError } from "../profile-lock";
import { HostRecoveryError, recoverHostWorkspaceCreates } from "../recovery";
import { composeHostServices, hostServeSteps, serveHost } from "../serve";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { REMOTE_AGENT_UPDATE_MAX_BYTES, type RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { Client, FULL, HOST, PROFILE, helloFrame, operation, repoDestination, settle, workspaceDestination, type EventFrame } from "../../transport/__tests__/remote-host-fixtures";
import { HOST_DIFF_LIMITS } from "../adapter";
import type { HostGatewayFactory } from "../agent-gateway";
import { CredentialTripwire, HOST_TRIPWIRE_TEXT, normalizedForMatch } from "../credential-tripwire";
import type { HostAgentInventory } from "../agent-inventory";
import type { AgentSessionConfigOption } from "@zeros/protocol/agent-events";
import { HostAgentSessions, type HostSessionEvents, type HostSessionGateway } from "../agent-sessions";
import { onWindows, profileRoot } from "./profile-fixtures";

const ENV_NAMES = [
  ...Object.keys(hostProfileEnv(hostProfileLayout("/x"))), "HOME", "USERPROFILE", "APPDATA", "XDG_CONFIG_HOME", "ZEROS_STATE_ROOT", "ZEROS_LOG_DIR",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_DIR", "GIT_INDEX_FILE",
];
let savedEnv: Record<string, string | undefined>;
let host: OpenHostProfile | null = null;
const dirs: string[] = [];

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
  probes.fetchRemote = 0;
  probes.detectRemote = [];
  probes.readdirs = [];
});
afterEach(() => {
  host?.release();
  host = null;
  setHostGitEnvironment(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// Git for Windows runs hooks and uploadpack through sh, which drops backslashes, and
// reads a backslash in a config value as an escape.
const posixPath = (file: string) => file.replaceAll("\\", "/");

// Windows refuses to open an existing hidden file for writing with "w", and Git for Windows hides `.git`.
function overwrite(file: string, bytes: Buffer | string) {
  const fd = fs.openSync(file, "r+");
  try {
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, typeof bytes === "string" ? Buffer.from(bytes) : bytes, 0, undefined, 0);
  } finally {
    fs.closeSync(fd);
  }
}

/** Git run by the test itself, with no personal configuration at all. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

/** PowerShell's own startup cache, which Windows PowerShell writes under the home it is given whenever the host runs it. */
const POWERSHELL_CACHE = path.join("AppData", "Local", "Microsoft", "Windows", "PowerShell");

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (onWindows && path.relative(dir, full) === POWERSHELL_CACHE) continue;
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}

/**
 * A temp world: a personal HOME whose Git configuration would sign, run hooks
 * and mark a canary; a repository with a remote that moved on, a files-to-copy
 * rule and a setup script; and an open host profile beside them.
 */
function world() {
  const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-port-")));
  dirs.push(t);
  const home = path.join(t, "home");
  const hooks = path.join(home, "hooks");
  const marker = path.join(t, "hook-ran");
  fs.mkdirSync(path.join(home, ".config", "git"), { recursive: true });
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "post-checkout"), `#!/bin/sh\necho ran >> "${posixPath(marker)}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, ".gitconfig"), `[zeros]\n\tcanary = home\n[core]\n\thooksPath = ${posixPath(hooks)}\n[commit]\n\tgpgsign = true\n`);
  fs.writeFileSync(path.join(home, ".config", "git", "config"), "[zeros]\n\txdgcanary = xdg\n");

  const remote = path.join(t, "remote.git");
  const seed = path.join(t, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "one\n");
  fs.writeFileSync(path.join(seed, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(seed, ".worktreeinclude"), ".env\n");
  fs.mkdirSync(path.join(seed, ".zeros"));
  fs.writeFileSync(path.join(seed, ".zeros", "settings.toml"), `[scripts]\nsetup = "touch SETUP_RAN"\n`);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "one");
  git(t, "clone", "-q", "--bare", seed, remote);

  const repo = path.join(t, "repo");
  git(t, "clone", "-q", remote, repo);
  fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
  const localBase = git(repo, "rev-parse", "origin/main");

  // The remote moves on; a fetch would bring this commit in.
  fs.writeFileSync(path.join(seed, "README.md"), "two\n");
  git(seed, "commit", "-q", "-am", "two");
  git(seed, "push", "-q", remote, "main");
  const remoteHead = git(seed, "rev-parse", "HEAD");

  // Any fetch or ls-remote, by any Git the engine runs, starts the remote's
  // upload-pack through the repository's own configuration: record it.
  const contacted = path.join(t, "remote-contacted");
  const uploadPack = path.join(t, "upload-pack");
  fs.writeFileSync(uploadPack, `#!/bin/sh\necho "$@" >> "${posixPath(contacted)}"\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  git(repo, "config", "remote.origin.uploadpack", posixPath(uploadPack));
  git(repo, "ls-remote", "-q", "origin", "HEAD");
  expect(fs.existsSync(contacted)).toBe(true);
  fs.rmSync(contacted);
  process.env.HOME = home;
  // Windows takes the home folder and app data from these, not HOME.
  if (onWindows) {
    process.env.USERPROFILE = home;
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
  }
  delete process.env.XDG_CONFIG_HOME;
  const homeBefore = snapshot(home);

  host = openHostProfile({ root: profileRoot(path.join(t, "profile")) });
  const repositories = new HostRepositories(host.hostDb, { profileRoot: host.layout.root, desktopRoots: host.desktopRoots });
  return { t, home, homeBefore, marker, repo, remote, localBase, remoteHead, contacted, repositories, profile: host.layout.root };
}

describe("host workspace creation with automation off", () => {
  it("creates a worktree from local refs without fetching, probing, seeding, setup or personal Git", async () => {
    const w = world();
    w.repositories.approve("repo-1", w.repo);
    const events: unknown[] = [];
    const port = new RealHostEnginePort(w.repositories, event => events.push(event));

    const reserved = port.allocateNativeWorkspaceId("task");
    const reservation = { operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId: reserved, repositoryId: "repo-1", reservedAt: Date.now() };
    const { nativeWorkspaceId } = await port.createWorkspace({
      operationId: reservation.operationId, workspaceId: reservation.workspaceId, nativeWorkspaceId: reserved, repositoryId: "repo-1",
    });
    // Exactly the id the host reserved, with its create journal closed.
    expect(nativeWorkspaceId).toBe(reserved);
    expect(getWorkspaceLifecycle(reserved)).toBeNull();
    expect(await port.workspaceCreation(reservation)).toBe("complete");
    expect(await port.workspaceCreation({ ...reservation, nativeWorkspaceId: port.allocateNativeWorkspaceId("other") })).toBe("absent");
    const ws = getWorkspaceById(nativeWorkspaceId);
    expect(ws).not.toBeNull();
    const wsPath = ws!.path;

    // Inside the host profile, at the commit already in the repository.
    expect(wsPath.startsWith(w.profile + path.sep)).toBe(true);
    expect(git(wsPath, "rev-parse", "HEAD")).toBe(w.localBase);
    expect(git(w.repo, "rev-parse", "origin/main")).toBe(w.localBase);
    expect(w.localBase).not.toBe(w.remoteHead);

    // No fetch or ls-remote: not asked for by the engine, and the remote was never contacted.
    expect(probes.fetchRemote).toBe(0);
    expect(probes.detectRemote.every(options => options?.offline === true)).toBe(true);
    expect(fs.existsSync(w.contacted)).toBe(false);

    // No files-to-copy seeding and no setup.
    expect(fs.existsSync(path.join(wsPath, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(wsPath, "SETUP_RAN"))).toBe(false);
    expect(ws!.setupState ?? null).toBeNull();

    // The personal hooks never ran and the personal home is untouched.
    expect(fs.existsSync(w.marker)).toBe(false);
    expect(snapshot(w.home)).toEqual(w.homeBefore);

    // Nothing written outside the profile, the repository and the test's own files.
    expect(fs.readdirSync(w.t).sort()).toEqual(["home", "profile", "remote.git", "repo", "seed", "upload-pack"]);
  });

  it("creates a workspace in a repository with no origin, keyed by a slug made from the repository id", async () => {
    const w = world();
    git(w.repo, "remote", "remove", "origin");
    w.repositories.approve("Web.App_1", w.repo);
    w.repositories.approve("web-app-1", path.join(w.t, "seed"));
    const port = new RealHostEnginePort(w.repositories, () => {});
    const made: Array<{ path: string; repoSlug: string }> = [];
    for (const repositoryId of ["Web.App_1", "web-app-1"]) {
      const reserved = port.allocateNativeWorkspaceId("task");
      const reservation = { operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId: reserved, repositoryId, reservedAt: Date.now() };
      await port.createWorkspace({ operationId: reservation.operationId, workspaceId: reservation.workspaceId, nativeWorkspaceId: reserved, repositoryId });
      expect(await port.workspaceCreation(reservation)).toBe("complete");
      made.push(getWorkspaceById(reserved)!);
    }
    // Two ids that read alike once lowercased and sanitized still get slugs of their own.
    expect(made.map(ws => ws.repoSlug)).toEqual([hostRepositorySlug("Web.App_1"), hostRepositorySlug("web-app-1")]);
    expect(made[0]!.repoSlug).toMatch(/^web-app-1-[0-9a-f]{12}$/);
    expect(made[0]!.repoSlug).not.toBe(made[1]!.repoSlug);
    expect(git(made[0]!.path, "rev-parse", "HEAD")).toBe(w.localBase);
    expect(probes.fetchRemote).toBe(0);
  });

  it("makes a repository slug only of lowercase letters, digits and dashes, bounded and stable", () => {
    for (const id of ["a", "..", "-x", "Ünïcode name/../x", "x".repeat(256), "web"]) {
      const slug = hostRepositorySlug(id);
      expect(slug, id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
      expect(slug.length, id).toBeLessThanOrEqual(45);
      expect(hostRepositorySlug(id)).toBe(slug);
    }
    expect(hostRepositorySlug("web")).not.toBe(hostRepositorySlug("Web"));
  });

  it("returns automation off and no setup command from the engine create", async () => {
    const w = world();
    const created = await createWorkspace({ repoRoot: w.repo, kind: "code", placement: "local", automation: "off", agentId: "fixture" });
    expect(created.automation).toBe("off");
    expect(created.setupCommand).toBeNull();
  });

  it.each([
    ["a setup script", { setupScript: "echo hi" }, /automation, which is off/],
    ["files to copy", { copyPaths: [".env"] }, /automation, which is off/],
    ["files to link", { symlinkPaths: [".env"] }, /automation, which is off/],
    ["repository scripts", { runRepoScripts: true }, /automation, which is off/],
    ["automatic setup", { allowAutoSetup: true }, /automation, which is off/],
    ["a design workspace", { kind: "design" as const }, /automation, which is off/],
    // Refused even earlier, by the organization placement check.
    ["a cloud placement", { placement: "cloud" as const }, /cloud|automation, which is off/],
    ["a prepared branch", { preparedId: "ws_abc123-task", preparedBranch: "abc-task" }, /automation, which is off/],
  ])("refuses %s when automation is off", async (_label, extra, message) => {
    const w = world();
    await expect(createWorkspace({ repoRoot: w.repo, kind: "code", placement: "local", automation: "off", ...extra } as never))
      .rejects.toThrow(message);
    expect(fs.readdirSync(path.join(w.profile, "workspaces"))).toEqual([]);
  });

  it("refuses a base that isn't already in the repository", async () => {
    const w = world();
    await expect(createWorkspace({ repoRoot: w.repo, kind: "code", placement: "local", automation: "off", baseBranch: "not-here" }))
      .rejects.toThrow(/base isn't available/);
    expect(probes.fetchRemote).toBe(0);
  });
});

describe("host Git environment", () => {
  it("hides personal and system Git configuration from every Git the engine runs, and restores it", async () => {
    const w = world();
    const env = gitProcessOptions().env;
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.HOME?.startsWith(w.profile + path.sep)).toBe(true);
    expect(env.GIT_CONFIG_GLOBAL?.startsWith(w.profile + path.sep)).toBe(true);
    expect(env.XDG_CONFIG_HOME?.startsWith(w.profile + path.sep)).toBe(true);
    const read = (key: string) => runFile("git", ["config", "--global", "--get", key], { cwd: w.repo }).then(r => r.stdout.trim(), () => "");
    expect(await read("zeros.canary")).toBe("");
    expect(await read("zeros.xdgcanary")).toBe("");
    expect(await read("core.hooksPath")).toBe("");

    host!.release();
    host = null;
    expect(hostGitEnvironment()).toBeNull();
    const desktop = gitProcessOptions().env;
    expect(desktop.GIT_CONFIG_NOSYSTEM).toBe(process.env.GIT_CONFIG_NOSYSTEM);
    expect(desktop.HOME).toBe(w.home);
    expect(await read("zeros.canary")).toBe("home");
  });

  it("refuses a relative host Git path", () => {
    expect(() => setHostGitEnvironment({ home: "rel", xdgConfigHome: "/a", globalConfig: "/b" })).toThrow(/absolute/);
  });
});

describe("approved repositories", () => {
  it("refuses folders that aren't a safe main checkout", () => {
    const w = world();
    const r = w.repositories;
    expect(() => r.approve("a", "repo")).toThrow(HostRepositoryError);
    const nested = path.join(w.profile, "nested");
    fs.mkdirSync(path.join(nested, ".git"), { recursive: true });
    expect(() => r.approve("a", nested)).toThrow(/overlaps the host profile/);
    expect(() => r.approve("a", w.remote)).toThrow(/not the main checkout/);
    expect(() => r.approve("", w.repo)).toThrow(/1 to 256/);

    // A linked worktree's .git is a file.
    const linked = path.join(w.t, "linked");
    git(w.repo, "worktree", "add", "-q", linked);
    expect(() => r.approve("a", linked)).toThrow(/not the main checkout/);

    // Inside a desktop root.
    const desktopRoot = host!.desktopRoots.find(root => root.startsWith(w.home));
    expect(desktopRoot).toBeDefined();
    const inside = path.join(desktopRoot!, "repo");
    fs.mkdirSync(path.join(inside, ".git"), { recursive: true });
    expect(() => r.approve("a", inside)).toThrow(/inside a desktop profile/);

    expect(r.approve("a", w.repo)).toBe(w.repo);
    expect(() => r.approve("a", w.repo)).toThrow(/already approved/);
    expect(() => r.approve("b", w.repo)).toThrow(/already approved/);
    expect(r.list()).toEqual([{ repositoryId: "a", root: w.repo, retired: false, state: "approved" }]);
  });

  it("re-verifies the folder on every use and never reuses a retired id", () => {
    const w = world();
    w.repositories.approve("a", w.repo);
    expect(w.repositories.root("a")).toBe(w.repo);
    fs.renameSync(w.repo, `${w.repo}-moved`);
    expect(() => w.repositories.root("a")).toThrow(HostRepositoryError);
    expect(w.repositories.isActive("a")).toBe(false);
    expect(w.repositories.list()).toEqual([{ repositoryId: "a", root: w.repo, retired: false, state: "unavailable" }]);
    fs.renameSync(`${w.repo}-moved`, w.repo);
    expect(w.repositories.isActive("a")).toBe(true);
    expect(w.repositories.retire("a")).toBe(true);
    expect(w.repositories.retire("a")).toBe(false);
    expect(w.repositories.root("a")).toBeNull();
    expect(w.repositories.isActive("a")).toBe(false);
    // The retired id can't come back, even for the same checkout; a new id can.
    expect(() => w.repositories.approve("a", w.repo)).toThrow(/already used/);
    expect(w.repositories.approve("b", w.repo)).toBe(w.repo);
    expect(w.repositories.list()).toEqual([
      { repositoryId: "a", root: w.repo, retired: true, state: "retired" },
      { repositoryId: "b", root: w.repo, retired: false, state: "approved" },
    ]);
  });

  it("refuses an id whose folder now holds a different Git repository", () => {
    const w = world();
    w.repositories.approve("a", w.repo);
    fs.renameSync(w.repo, `${w.repo}-old`);
    git(w.t, "clone", "-q", w.remote, w.repo);
    expect(() => w.repositories.root("a")).toThrow(/moved or changed/);
    expect(w.repositories.isActive("a")).toBe(false);
    const port = new RealHostEnginePort(w.repositories, () => {});
    expect(port.repositoryApproved("a")).toBe(false);
    // The original checkout returning to its folder is the approved one again.
    fs.renameSync(w.repo, `${w.repo}-other`);
    fs.renameSync(`${w.repo}-old`, w.repo);
    expect(port.repositoryApproved("a")).toBe(true);
    expect([port.repositoryName("a"), port.repositoryName("unknown")]).toEqual([path.basename(w.repo), null]);
  });

  it("keeps an existing workspace readable after a macOS restart gives the volume a new device number", async () => {
    const w = world();
    const volume = { uuid: "3F9B2366-0000-4000-8000-000000000001" };
    const mac = new HostRepositories(host!.hostDb, { profileRoot: host!.layout.root, desktopRoots: host!.desktopRoots }, Date.now,
      { platform: "darwin", volumeUuid: () => volume.uuid });
    mac.approve("a", w.repo);
    const port = new RealHostEnginePort(mac, () => {});
    const reserved = port.allocateNativeWorkspaceId("task");
    const reservation = { operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId: reserved, repositoryId: "a", reservedAt: Date.now() };
    await port.createWorkspace({ operationId: reservation.operationId, workspaceId: reservation.workspaceId, nativeWorkspaceId: reserved, repositoryId: "a" });
    fs.writeFileSync(path.join(getWorkspaceById(reserved)!.path, "README.md"), "changed before the restart\n");

    // The restart: the same folder and inode, read under another device number.
    const db = host!.hostDb;
    const trigger = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'host_repositories_fixed'").get() as { sql: string }).sql;
    db.exec("DROP TRIGGER host_repositories_fixed");
    db.prepare("UPDATE host_repositories SET git_dev = '1' WHERE repository_id = 'a'").run();
    db.exec(trigger);

    expect(port.repositoryApproved("a")).toBe(true);
    expect(await port.workspaceCreation(reservation)).toBe("complete");
    expect((await port.diff(reserved, "a", HOST_DIFF_LIMITS))!.patch).toContain("+changed before the restart");
    // Another volume at the same path: nothing is readable any more.
    volume.uuid = "3F9B2366-0000-4000-8000-000000000002";
    expect(port.repositoryApproved("a")).toBe(false);
    expect(await port.diff(reserved, "a", HOST_DIFF_LIMITS)).toBeNull();
  });

  it("keeps an approved row fixed", () => {
    const w = world();
    w.repositories.approve("a", w.repo);
    const db = host!.hostDb;
    expect(() => db.prepare("UPDATE host_repositories SET root = '/tmp' WHERE repository_id = 'a'").run()).toThrow();
    expect(() => db.prepare("UPDATE host_repositories SET git_ino = '1' WHERE repository_id = 'a'").run()).toThrow();
    expect(() => db.prepare(
      "INSERT OR REPLACE INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at) VALUES ('a', '/tmp', '/tmp/.git', '1', '1', 1)",
    ).run()).toThrow();
    expect(() => db.prepare("DELETE FROM host_repositories WHERE repository_id = 'a'").run()).toThrow();
    expect(w.repositories.root("a")).toBe(w.repo);
    w.repositories.retire("a");
    expect(() => db.prepare("UPDATE host_repositories SET retired_at = NULL WHERE repository_id = 'a'").run()).toThrow();
  });
});

describe("real engine port", () => {
  it("refuses an unapproved repository and a non-fixture agent", async () => {
    const w = world();
    const port = new RealHostEnginePort(w.repositories, () => {});
    await expect(createVia(port, "nope")).rejects.toThrow(HostEnginePortError);
    expect(port.repositoryApproved("nope")).toBe(false);
    w.repositories.approve("a", w.repo);
    expect(port.repositoryApproved("a")).toBe(true);
    await expect(createVia(port, "a", { agentId: "claude" })).rejects.toThrow(/fixture agent only/);
  });

  it("scopes chats to their workspace and runs turns on the fixture", async () => {
    const w = world();
    w.repositories.approve("a", w.repo);
    const events: Array<{ kind: string }> = [];
    const port = new RealHostEnginePort(w.repositories, event => events.push(event));
    const one = (await createVia(port, "a")).nativeWorkspaceId;
    const two = (await createVia(port, "a")).nativeWorkspaceId;
    expect(one).not.toBe(two);
    expect(await port.getWorkspace(one)).toMatchObject({ status: expect.any(String), branch: expect.any(String) });
    expect(Object.keys((await port.getWorkspace(one))!).sort()).toEqual(["branch", "status", "title"]);

    const chat = await port.upsertChatIfOwnedOrAbsent(one, { chatId: "chat-1", title: "First" });
    expect(chat).toMatchObject({ status: "saved", chat: { chatId: "chat-1", title: "First", agentId: "fixture" } });
    expect(await port.chatWorkspace("chat-1")).toBe(one);
    expect((await port.listChats(one)).map(c => c.chatId)).toEqual(["chat-1"]);
    expect(await port.listChats(two)).toEqual([]);
    expect(await port.upsertChatIfOwnedOrAbsent(two, { chatId: "chat-1", title: "Stolen" })).toEqual({ status: "foreign" });
    expect(getChat("chat-1")).toMatchObject({ folder: getWorkspaceById(one)!.path, title: "First" });
    expect(await port.upsertChatIfOwnedOrAbsent(one, { chatId: "chat-1", title: "Renamed" })).toMatchObject({ status: "saved", chat: { title: "Renamed" } });
    await expect(port.upsertChatIfOwnedOrAbsent(one, { chatId: "chat-2", agentId: "claude" })).rejects.toThrow(/fixture agent only/);

    await expect(port.startTurn({ nativeWorkspaceId: two, chatId: "chat-1", turnId: "t1", prompt: "hi" , authorize: () => true })).rejects.toThrow(/another workspace/);
    expect(await port.cancelTurn({ nativeWorkspaceId: two, chatId: "chat-1", turnId: "t1" })).toEqual({ cancelled: false });
    await port.startTurn({ nativeWorkspaceId: one, chatId: "chat-1", turnId: "t1", prompt: "hi" , authorize: () => true });
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    // Cancel names the turn: another turn id in the same chat cancels nothing.
    expect(await port.cancelTurn({ nativeWorkspaceId: one, chatId: "chat-1", turnId: "t0" })).toEqual({ cancelled: false });
    expect(await port.cancelTurn({ nativeWorkspaceId: one, chatId: "chat-1", turnId: "t1" })).toEqual({ cancelled: true });
  });

  it("claims an absent chat id for exactly one workspace and refuses unbound and deleted ids", async () => {
    const w = world();
    w.repositories.approve("a", w.repo);
    const port = new RealHostEnginePort(w.repositories, () => {});
    const one = (await createVia(port, "a")).nativeWorkspaceId;
    const two = (await createVia(port, "a")).nativeWorkspaceId;
    const claims = await Promise.all([
      port.upsertChatIfOwnedOrAbsent(one, { chatId: "race", title: "one" }),
      port.upsertChatIfOwnedOrAbsent(two, { chatId: "race", title: "two" }),
    ]);
    expect(claims.map(claim => claim.status).sort()).toEqual(["foreign", "saved"]);
    expect(getChat("race")).toMatchObject({ title: "one", folder: getWorkspaceById(one)!.path });

    // A chat the desktop saved with no folder is not adopted by a workspace.
    upsertEngineChat({ ...getChat("race")!, id: "loose", folder: "" });
    expect(await port.upsertChatIfOwnedOrAbsent(one, { chatId: "loose" })).toEqual({ status: "unbound" });
    expect(getChat("loose")!.folder).toBe("");

    // A deleted id is not revived.
    deleteChat("race");
    expect(await port.upsertChatIfOwnedOrAbsent(one, { chatId: "race" })).toEqual({ status: "tombstoned" });
    expect(getChat("race")).toBeNull();
  });
});

describe("real engine port: the controlled fixture edit and the bounded diff", () => {
  type Event = { kind: string; turnId?: string; providerRequestId?: string; text?: string };

  async function setupEdit() {
    const w = world();
    w.repositories.approve("a", w.repo);
    const events: Event[] = [];
    const port = new RealHostEnginePort(w.repositories, event => events.push(event as Event));
    const native = (await createVia(port, "a")).nativeWorkspaceId;
    const checkout = getWorkspaceById(native)!.path;
    await port.upsertChatIfOwnedOrAbsent(native, { chatId: "chat-1" });
    let turns = 0;
    /** Runs a turn up to its edit request, with the permission allowed. */
    const editRequest = async () => {
      const turnId = `t${++turns}`;
      await port.startTurn({ nativeWorkspaceId: native, chatId: "chat-1", turnId, prompt: "edit it" , authorize: () => true });
      const permission = events.find(event => event.kind === "permission" && event.turnId === turnId)!;
      expect(await port.answer({ providerRequestId: permission.providerRequestId!, kind: "permission", response: { decision: "allow" } })).toBe(true);
      const edit = events.find(event => event.kind === "edit" && event.turnId === turnId);
      expect(edit).toMatchObject({ providerRequestId: expect.any(String) });
      return { turnId, providerRequestId: edit!.providerRequestId! };
    };
    const write = async (authorize = () => true) => {
      const { turnId, providerRequestId } = await editRequest();
      const outcome = await port.writeFixtureFile({ nativeWorkspaceId: native, repositoryId: "a", providerRequestId, authorize });
      // The provider always hears the outcome and finishes the turn.
      expect(events.some(event => event.kind === "done" && event.turnId === turnId)).toBe(true);
      return outcome;
    };
    return { w, port, native, checkout, readme: path.join(checkout, "README.md"), events, write, editRequest };
  }

  it("declares Edit on the edit's permission, and on a refusal for want of it skips the edit without any text", async () => {
    const e = await setupEdit();
    const original = fs.readFileSync(e.readme, "utf8");
    await e.port.startTurn({ nativeWorkspaceId: e.native, chatId: "chat-1", turnId: "t-refused", prompt: "edit it", authorize: () => true });
    const permission = e.events.find(event => event.kind === "permission" && event.turnId === "t-refused")!;
    expect(permission).toMatchObject({ title: "Edit README.md", needs: "edit" });
    e.port.refuseForCapability(permission.providerRequestId!);
    const turn = e.events.filter(event => event.turnId === "t-refused");
    expect(turn.map(event => [event.kind, event.text ?? null])).toEqual([
      ["text", "Looking at the workspace."], ["permission", null], ["text", "Done."], ["done", null],
    ]);
    expect(fs.readFileSync(e.readme, "utf8")).toBe(original);
    expect(e.port.provider.received).toEqual([]);
  });

  it("writes the tracked fixture file only when authorized immediately before the write", async () => {
    const e = await setupEdit();
    const original = fs.readFileSync(e.readme, "utf8");
    let asked = 0;
    expect(await e.write(() => { asked += 1; return false; })).toBe("refused");
    expect(asked).toBe(1);
    expect(fs.readFileSync(e.readme, "utf8")).toBe(original);
    expect(await e.write()).toBe("written");
    expect(fs.readFileSync(e.readme, "utf8")).toBe(FIXTURE_EDIT_CONTENT);
    expect(e.events.filter(event => event.kind === "text").map(event => event.text)).toEqual(expect.arrayContaining([
      "The host did not allow editing README.md.", "Edited README.md.",
    ]));
    // A request the provider never made, or one already decided, writes nothing.
    expect(await e.port.writeFixtureFile({ nativeWorkspaceId: e.native, repositoryId: "a", providerRequestId: "fixture-request-999", authorize: () => true })).toBe("refused");
  });

  it("refuses a link, a second name, a FIFO, a missing file or another workspace, without blocking or touching the target", async () => {
    const e = await setupEdit();
    const outside = path.join(e.w.t, "outside.txt");
    fs.writeFileSync(outside, "outside\n");
    const swap = (make: () => void) => {
      fs.rmSync(e.readme, { force: true });
      make();
    };
    swap(() => fs.symlinkSync(outside, e.readme));
    expect(await e.write()).toBe("refused");
    expect(fs.readFileSync(outside, "utf8")).toBe("outside\n");
    swap(() => fs.linkSync(outside, e.readme));
    expect(await e.write()).toBe("refused");
    expect(fs.readFileSync(outside, "utf8")).toBe("outside\n");
    if (!onWindows) {
      swap(() => execFileSync("mkfifo", [e.readme]));
      expect(await e.write()).toBe("refused");
    }
    swap(() => undefined);
    expect(await e.write()).toBe("refused");
    expect(fs.readdirSync(path.dirname(e.readme))).not.toContain(path.basename(e.readme));

    fs.writeFileSync(e.readme, "one\n", { flag: "wx" });
    const other = (await createVia(e.port, "a")).nativeWorkspaceId;
    const { providerRequestId } = await e.editRequest();
    expect(await e.port.writeFixtureFile({ nativeWorkspaceId: other, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("refused");
    expect(fs.readFileSync(e.readme, "utf8")).toBe("one\n");
    expect(fs.readFileSync(path.join(getWorkspaceById(other)!.path, "README.md"), "utf8")).toBe("one\n");
  });

  it("reads a diff against HEAD with relative paths only, bounded in files and bytes", async () => {
    const e = await setupEdit();
    expect(await e.port.diff(e.native, "a", { maxBytes: 64 * 1024, maxFiles: 10 })).toEqual({ files: [], patch: "", truncated: false });
    expect(await e.write()).toBe("written");
    fs.writeFileSync(path.join(e.checkout, ".gitignore"), ".env\nnode_modules\n");
    const full = await e.port.diff(e.native, "a", { maxBytes: 64 * 1024, maxFiles: 10 });
    expect(full!.files).toEqual([
      { path: ".gitignore", additions: 1, deletions: 0 },
      { path: "README.md", additions: 1, deletions: 1 },
    ]);
    expect(full!.patch).toContain("diff --git a/README.md b/README.md");
    expect(full!.truncated).toBe(false);
    expect(JSON.stringify(full)).not.toContain(e.checkout);
    expect(JSON.stringify(full)).not.toContain(e.w.t);

    const bounded = await e.port.diff(e.native, "a", { maxBytes: 40, maxFiles: 1 });
    expect(bounded!.files).toEqual([{ path: ".gitignore", additions: 1, deletions: 0 }]);
    expect(bounded!.truncated).toBe(true);
    expect(Buffer.byteLength(bounded!.patch)).toBeLessThanOrEqual(40);
    expect(bounded!.patch).not.toContain("README.md");
    expect(await e.port.diff("ws_000000-missing", "a", { maxBytes: 40, maxFiles: 1 })).toBeNull();
  });
});

describe("real engine port: diff and edit only in the proven managed checkout", () => {
  type Event = { kind: string; turnId?: string; providerRequestId?: string; text?: string };
  const LIMITS = { maxBytes: 64 * 1024, maxFiles: 10 };

  /** A bound workspace with an uncommitted change, an edit request ready, and a second managed checkout of the same repository. */
  async function bound() {
    const w = world();
    w.repositories.approve("a", w.repo);
    const events: Event[] = [];
    const port = new RealHostEnginePort(w.repositories, event => events.push(event as Event));
    const native = (await createVia(port, "a")).nativeWorkspaceId;
    const checkout = getWorkspaceById(native)!.path;
    fs.writeFileSync(path.join(checkout, "README.md"), "changed in place\n");
    const sibling = getWorkspaceById((await createVia(port, "a")).nativeWorkspaceId)!.path;
    fs.writeFileSync(path.join(sibling, "README.md"), "sibling change\n");
    await port.upsertChatIfOwnedOrAbsent(native, { chatId: "chat-1" });
    let turns = 0;
    const editRequest = async () => {
      const turnId = `t${++turns}`;
      await port.startTurn({ nativeWorkspaceId: native, chatId: "chat-1", turnId, prompt: "edit it" , authorize: () => true });
      const permission = events.find(event => event.kind === "permission" && event.turnId === turnId)!;
      await port.answer({ providerRequestId: permission.providerRequestId!, kind: "permission", response: { decision: "allow" } });
      return events.find(event => event.kind === "edit" && event.turnId === turnId)!.providerRequestId!;
    };
    const moved = path.join(path.dirname(checkout), "moved-away");
    return { w, port, native, checkout, sibling, moved, events, editRequest };
  }

  /** Every README the test could have touched, by path. */
  const readmes = (...dirs: string[]) => Object.fromEntries(dirs.map(dir => [dir, fs.readFileSync(path.join(dir, "README.md"), "utf8")]));

  it("diffs and edits the bound checkout while it is still the one the host made", async () => {
    const b = await bound();
    expect((await b.port.diff(b.native, "a", LIMITS))!.patch).toContain("+changed in place");
    // The trusted repository identity comes from the binding: any other is refused.
    const other = path.join(b.w.t, "other-repo");
    git(b.w.t, "clone", "-q", b.w.repo, other);
    b.w.repositories.approve("b", other);
    expect(await b.port.diff(b.native, "b", LIMITS)).toBeNull();
    expect(await b.port.diff(b.native, "missing", LIMITS)).toBeNull();
    const providerRequestId = await b.editRequest();
    expect(await b.port.writeFixtureFile({ nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("written");
  });

  it("neither diffs nor edits a bound checkout replaced by a link to itself", async () => {
    const b = await bound();
    fs.renameSync(b.checkout, b.moved);
    fs.symlinkSync(b.moved, b.checkout);
    expect(await b.port.diff(b.native, "a", LIMITS)).toBeNull();
    const providerRequestId = await b.editRequest();
    expect(await b.port.writeFixtureFile({ nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("refused");
    expect(readmes(b.moved, b.sibling)).toEqual({ [b.moved]: "changed in place\n", [b.sibling]: "sibling change\n" });
  });

  it("neither diffs nor edits a bound checkout replaced by another managed checkout of the same repository", async () => {
    const b = await bound();
    fs.renameSync(b.checkout, b.moved);
    fs.renameSync(b.sibling, b.checkout);
    expect(await b.port.diff(b.native, "a", LIMITS)).toBeNull();
    const providerRequestId = await b.editRequest();
    expect(await b.port.writeFixtureFile({ nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("refused");
    expect(readmes(b.moved, b.checkout)).toEqual({ [b.moved]: "changed in place\n", [b.checkout]: "sibling change\n" });
  });

  it("does not adopt the branch of another registered worktree moved onto the checkout path", async () => {
    const b = await bound();
    const original = getWorkspaceById(b.native)!.branch;
    git(b.w.repo, "worktree", "move", "-f", "-f", b.checkout, b.moved);
    git(b.w.repo, "worktree", "move", "-f", "-f", b.sibling, b.checkout);
    git(b.checkout, "switch", "-qc", "other-worktree");
    const restarted = new RealHostEnginePort(b.w.repositories, () => {});
    expect(await restarted.diff(b.native, "a", LIMITS)).toBeNull();
    expect(getWorkspaceById(b.native)?.branch).toBe(original);
  });

  it("neither diffs nor edits a bound checkout replaced by an ordinary clone", async () => {
    const b = await bound();
    fs.renameSync(b.checkout, b.moved);
    git(path.dirname(b.checkout), "clone", "-q", b.w.repo, b.checkout);
    fs.writeFileSync(path.join(b.checkout, "README.md"), "clone change\n");
    expect(await b.port.diff(b.native, "a", LIMITS)).toBeNull();
    const providerRequestId = await b.editRequest();
    expect(await b.port.writeFixtureFile({ nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("refused");
    expect(readmes(b.moved, b.checkout)).toEqual({ [b.moved]: "changed in place\n", [b.checkout]: "clone change\n" });
  });

  it("delivers no diff and makes no edit when the checkout is replaced after its ownership was proven", async () => {
    const b = await bound();
    const swap = () => {
      fs.renameSync(b.checkout, b.moved);
      fs.renameSync(b.sibling, b.checkout);
    };
    const port = b.port as unknown as {
      readDiff: (...args: unknown[]) => Promise<unknown>;
      ownedCheckout: (...args: unknown[]) => Promise<unknown>;
    };
    // During the diff's own Git read.
    const readDiff = port.readDiff.bind(b.port);
    port.readDiff = async (...args) => {
      const read = await readDiff(...args);
      swap();
      return read;
    };
    expect(await b.port.diff(b.native, "a", LIMITS)).toBeNull();
    port.readDiff = readDiff;
    // Back, then swapped again once the edit's ownership proof has returned.
    fs.renameSync(b.checkout, b.sibling);
    fs.renameSync(b.moved, b.checkout);
    expect(await b.port.diff(b.native, "a", LIMITS)).not.toBeNull();
    const owned = port.ownedCheckout.bind(b.port);
    port.ownedCheckout = async (...args) => {
      const proof = await owned(...args);
      swap();
      return proof;
    };
    const providerRequestId = await b.editRequest();
    expect(await b.port.writeFixtureFile({ nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("refused");
    expect(readmes(b.moved, b.checkout)).toEqual({ [b.moved]: "changed in place\n", [b.checkout]: "sibling change\n" });
  });

  {
    const changes: Array<[string, (b: Awaited<ReturnType<typeof bound>>) => () => void, ("written" | undefined)?]> = [
      ["the file is moved away and another takes its name", b => {
        const readme = path.join(b.checkout, "README.md");
        const away = path.join(b.w.t, "moved-readme");
        fs.renameSync(readme, away);
        fs.writeFileSync(readme, "planted\n");
        return () => expect([fs.readFileSync(away, "utf8"), fs.readFileSync(readme, "utf8")]).toEqual(["changed in place\n", "planted\n"]);
      }],
      ["the file gains a second name", b => {
        const second = path.join(b.w.t, "second-name");
        fs.linkSync(path.join(b.checkout, "README.md"), second);
        return () => expect(fs.readFileSync(second, "utf8")).toBe("changed in place\n");
      }],
      ["the checkout is replaced by another managed checkout", b => {
        // Windows refuses to rename a folder while a file in it is open, and the edit holds its file open from
        // before verification until the write, so there the checkout cannot be replaced and the edit lands in place.
        if (process.platform === "win32") {
          expect(() => fs.renameSync(b.checkout, b.moved)).toThrow(expect.objectContaining({ code: "EPERM" }));
          return () => expect(readmes(b.checkout, b.sibling)).toEqual({ [b.checkout]: FIXTURE_EDIT_CONTENT, [b.sibling]: "sibling change\n" });
        }
        fs.renameSync(b.checkout, b.moved);
        fs.renameSync(b.sibling, b.checkout);
        return () => expect(readmes(b.moved, b.checkout)).toEqual({ [b.moved]: "changed in place\n", [b.checkout]: "sibling change\n" });
      }, process.platform === "win32" ? "written" : undefined],
      ["the folder stays, but Git now names it another worktree", b => {
        const gitFile = path.join(b.checkout, ".git");
        overwrite(gitFile, fs.readFileSync(path.join(b.sibling, ".git")));
        return () => expect(readmes(b.checkout, b.sibling)).toEqual({ [b.checkout]: "changed in place\n", [b.sibling]: "sibling change\n" });
      }],
      ["the folder stays, but its worktree registration moves to another branch", b => {
        const admin = fs.readFileSync(path.join(b.checkout, ".git"), "utf8").replace(/^gitdir: /, "").trim();
        fs.writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/elsewhere\n");
        return () => expect(readmes(b.checkout)).toEqual({ [b.checkout]: "changed in place\n" });
      }],
    ];
    for (const [name, change, landed] of changes) it(`checks again after verification, which may run Git, and writes nothing when ${name}`, async () => {
      const b = await bound();
      let unchanged: (() => void) | undefined;
      let failed: unknown;
      const providerRequestId = await b.editRequest();
      const outcome = await b.port.writeFixtureFile({
        nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId,
        // Verification is the slow step: it verifies the repository with Git.
        verify: () => {
          try { unchanged = change(b); } catch (error) { failed = error; }
          return true;
        },
        authorize: () => true,
      });
      // The change itself must happen; when Windows refuses it (a folder in use can't be renamed), say how.
      expect(failed, String(failed)).toBeUndefined();
      expect(unchanged).toBeDefined();
      expect(outcome).toBe(landed ?? "refused");
      unchanged!();
    });
  }

  it("runs no Git once the final authorization starts, so a grant that lapses during the last repository verification writes nothing", async () => {
    const b = await bound();
    const clock = { now: 1_000 };
    const expiresAt = 2_000;
    const order: string[] = [];
    const repositories = b.w.repositories as unknown as { root: (id: string) => string | null };
    const root = repositories.root.bind(b.w.repositories);
    let verifying = false;
    repositories.root = id => {
      order.push("repository verification");
      // The last full verification (Git) takes long enough for the grant to expire.
      if (verifying) clock.now = expiresAt;
      return root(id);
    };
    const providerRequestId = await b.editRequest();
    const outcome = await b.port.writeFixtureFile({
      nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId,
      verify: () => {
        order.push("verify");
        verifying = true;
        return true;
      },
      authorize: () => {
        order.push("authorize");
        return clock.now < expiresAt;
      },
    });
    expect(outcome).toBe("refused");
    expect(readmes(b.checkout)).toEqual({ [b.checkout]: "changed in place\n" });
    expect(order.at(-1)).toBe("authorize");
    expect(order.slice(order.indexOf("verify"))).toContain("repository verification");
    // Granted throughout: the same sequence writes.
    verifying = false;
    clock.now = 1_000;
    order.length = 0;
    const next = await b.editRequest();
    expect(await b.port.writeFixtureFile({
      nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId: next,
      verify: () => true, authorize: () => { order.push("authorize"); return clock.now < expiresAt; },
    })).toBe("written");
    expect(order.at(-1)).toBe("authorize");
  });

  it("refuses the edit when the file stops being tracked during authorization while its folder, branch and descriptor stay", async () => {
    const b = await bound();
    const branch = git(b.checkout, "rev-parse", "--abbrev-ref", "HEAD");
    const providerRequestId = await b.editRequest();
    const outcome = await b.port.writeFixtureFile({
      nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId,
      verify: () => {
        git(b.checkout, "rm", "--cached", "-q", "README.md");
        return true;
      },
      authorize: () => true,
    });
    expect(outcome).toBe("refused");
    expect(readmes(b.checkout)).toEqual({ [b.checkout]: "changed in place\n" });
    expect(git(b.checkout, "ls-files", "--", "README.md")).toBe("");
    expect(git(b.checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
  });

  it.each([false, true])("repairs only the intended branch after a lost switch reply, unrelated switch %s", async moved => {
    const b = await bound();
    git(b.checkout, "restore", "README.md");
    const from = git(b.checkout, "branch", "--show-current");
    const sha = git(b.checkout, "rev-parse", "HEAD");
    const name = "next-branch";
    git(b.checkout, "branch", name);
    const module = await import("../../git/git-exec");
    const run = module.runGit;
    const drop = vi.spyOn(module, "runGit").mockImplementation(async (...args) => {
      const result = await run(...args);
      if (args[1][0] === "switch") throw new Error("lost reply after switch");
      return result;
    });
    try {
      await expect(b.port.changeCheckout(b.native, "a", {
        operation: "git.checkoutBranch", params: { name, expectedHead: sha, expectedTarget: sha },
      }, () => true)).rejects.toThrow();
    } finally { drop.mockRestore(); }
    expect(git(b.checkout, "branch", "--show-current")).toBe(name);
    if (moved) git(b.checkout, "switch", "-q", "-c", "unrelated");
    const restarted = new RealHostEnginePort(b.w.repositories, () => {});
    const read = await restarted.getWorkspace(b.native);
    expect(read?.branch).toBe(moved ? undefined : name);
    expect(getWorkspaceById(b.native)?.branch).toBe(moved ? from : name);
    if (!moved) expect(await restarted.readCheckout(b.native, "a", { operation: "git.status", params: {} })).not.toBeNull();
  });

  it("delivers no diff when the checkout switches branch while the diff is collected", async () => {
    const b = await bound();
    const port = b.port as unknown as { readDiff: (...args: unknown[]) => Promise<unknown> };
    const readDiff = port.readDiff.bind(b.port);
    port.readDiff = async (...args) => {
      const read = await readDiff(...args);
      git(b.checkout, "switch", "-q", "-c", "elsewhere");
      return read;
    };
    expect(await b.port.diff(b.native, "a", LIMITS)).toBeNull();
    port.readDiff = readDiff;
    git(b.checkout, "switch", "-q", "-");
    expect(await b.port.diff(b.native, "a", LIMITS)).not.toBeNull();
  });

  it("delivers no diff and makes no edit when Git's ownership of the checkout changes while the folder stays", async () => {
    const b = await bound();
    const gitFile = path.join(b.checkout, ".git");
    const own = fs.readFileSync(gitFile);
    const port = b.port as unknown as { readDiff: (...args: unknown[]) => Promise<unknown>; ownedCheckout: (...args: unknown[]) => Promise<unknown> };
    const readDiff = port.readDiff.bind(b.port);
    port.readDiff = async (...args) => {
      const read = await readDiff(...args);
      overwrite(gitFile, fs.readFileSync(path.join(b.sibling, ".git")));
      return read;
    };
    expect(await b.port.diff(b.native, "a", LIMITS)).toBeNull();
    port.readDiff = readDiff;
    overwrite(gitFile, own);
    expect(await b.port.diff(b.native, "a", LIMITS)).not.toBeNull();
    // Once the edit's ownership proof has returned.
    const owned = port.ownedCheckout.bind(b.port);
    port.ownedCheckout = async (...args) => {
      const proof = await owned(...args);
      overwrite(gitFile, fs.readFileSync(path.join(b.sibling, ".git")));
      return proof;
    };
    const providerRequestId = await b.editRequest();
    expect(await b.port.writeFixtureFile({ nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("refused");
    expect(readmes(b.checkout, b.sibling)).toEqual({ [b.checkout]: "changed in place\n", [b.sibling]: "sibling change\n" });
  });

  it("reports a write that failed after it started as uncertain, records it before the provider reports, and never retries", async () => {
    const b = await bound();
    const order: string[] = [];
    b.port.beforeWrite = fd => {
      fs.ftruncateSync(fd, 0);
      throw new Error("ENOSPC");
    };
    const providerRequestId = await b.editRequest();
    const seen = b.events.length;
    const outcome = await b.port.writeFixtureFile({
      nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true,
      settle: settled => order.push(`settled ${settled}`, `events ${b.events.length - seen}`),
    });
    expect(outcome).toBe("uncertain");
    // The file did change: it is never reported as refused.
    expect(fs.readFileSync(path.join(b.checkout, "README.md"), "utf8")).toBe("");
    expect(order).toEqual(["settled uncertain", "events 0"]);
    expect(b.events.slice(seen).map(event => event.text).filter(Boolean)).toContain("The host could not confirm whether README.md was edited.");
    // The same request is decided once.
    b.port.beforeWrite = undefined;
    expect(await b.port.writeFixtureFile({ nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true })).toBe("refused");
    expect(fs.readFileSync(path.join(b.checkout, "README.md"), "utf8")).toBe("");
  });

  it("reports uncertain when the outcome can't be recorded, and still answers the provider", async () => {
    const b = await bound();
    const providerRequestId = await b.editRequest();
    const outcome = await b.port.writeFixtureFile({
      nativeWorkspaceId: b.native, repositoryId: "a", providerRequestId, authorize: () => true,
      settle: () => { throw new Error("SQLITE_FULL"); },
    });
    expect(outcome).toBe("uncertain");
    expect(b.events.some(event => event.text === "The host could not confirm whether README.md was edited.")).toBe(true);
    expect(b.events.some(event => event.kind === "done")).toBe(true);
  });
});

describe("host checkouts stay inside the profile", () => {
  it("ignores the person's workspaces.path preference for a host create", async () => {
    const w = world();
    const elsewhere = path.join(w.t, "my-worktrees");
    fs.mkdirSync(elsewhere);
    opSettingsWrite("repo-local", { workspaces: { path: elsewhere } }, w.repo);
    w.repositories.approve("repo-1", w.repo);
    const port = new RealHostEnginePort(w.repositories, () => {});
    const { nativeWorkspaceId } = await createVia(port, "repo-1");
    const ws = getWorkspaceById(nativeWorkspaceId)!;
    expect(ws.path.startsWith(path.join(w.profile, "workspaces") + path.sep)).toBe(true);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a linked folder on the way to a checkout and never treats a linked workspace as its reservation's", async () => {
    const w = world();
    w.repositories.approve("repo-1", w.repo);
    const port = new RealHostEnginePort(w.repositories, () => {});
    const reservedAt = Date.now();
    const first = port.allocateNativeWorkspaceId("task");
    const reservation = { operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId: first, repositoryId: "repo-1", reservedAt };
    await port.createWorkspace({
      operationId: reservation.operationId, workspaceId: reservation.workspaceId, nativeWorkspaceId: first, repositoryId: "repo-1",
    });
    expect(await port.workspaceCreation(reservation)).toBe("complete");
    // Another operation's marker: someone else's workspace with that id.
    expect(await port.workspaceCreation({ ...reservation, operationId: randomUUID() })).toBe("unverified");
    expect(await port.workspaceCreation({ ...reservation, workspaceId: randomUUID() })).toBe("unverified");

    // The repository's folder inside the profile is swapped for a link to outside.
    const container = path.dirname(getWorkspaceById(first)!.path);
    const outside = path.join(w.t, "outside");
    fs.mkdirSync(outside);
    fs.renameSync(container, path.join(w.t, "moved-container"));
    fs.symlinkSync(outside, container);
    expect(await port.workspaceCreation(reservation)).toBe("unverified");
    await expect(createVia(port, "repo-1")).rejects.toThrow(/link or file/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe("a create is proven by its own operation", () => {
  async function created(w: ReturnType<typeof world>) {
    w.repositories.approve("repo-1", w.repo);
    const port = new RealHostEnginePort(w.repositories, () => {});
    const reservation = {
      operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId: port.allocateNativeWorkspaceId("task"),
      repositoryId: "repo-1", reservedAt: Date.now(),
    };
    await port.createWorkspace({
      operationId: reservation.operationId, workspaceId: reservation.workspaceId,
      nativeWorkspaceId: reservation.nativeWorkspaceId, repositoryId: "repo-1",
    });
    expect(await port.workspaceCreation(reservation)).toBe("complete");
    return { port, reservation, wsPath: getWorkspaceById(reservation.nativeWorkspaceId)!.path };
  }

  it("leaves a create whose checkout is gone unresolved", async () => {
    const w = world();
    const { port, reservation, wsPath } = await created(w);
    fs.rmSync(wsPath, { recursive: true, force: true });
    expect(await port.workspaceCreation(reservation)).toBe("unverified");
  });

  it("leaves a create whose path now holds an unrelated folder unresolved", async () => {
    const w = world();
    const { port, reservation, wsPath } = await created(w);
    fs.rmSync(wsPath, { recursive: true, force: true });
    fs.mkdirSync(wsPath);
    git(wsPath, "init", "-q");
    expect(await port.workspaceCreation(reservation)).toBe("unverified");
  });

  it("leaves a create unresolved when its checkout was moved into another managed folder and replaced by a link", async () => {
    const w = world();
    const { port, reservation, wsPath } = await created(w);
    const managedElsewhere = path.join(path.dirname(wsPath), "elsewhere-checkout");
    fs.renameSync(wsPath, managedElsewhere);
    fs.symlinkSync(managedElsewhere, wsPath);
    expect(await port.workspaceCreation(reservation)).toBe("unverified");
    expect(fs.lstatSync(wsPath).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(managedElsewhere, ".git"))).toBe(true);
  });

  it("never proves a create whose operation marker is missing or another's", async () => {
    const w = world();
    const { port, reservation } = await created(w);
    setWorkspaceMeta(reservation.nativeWorkspaceId, HOST_OPERATION_META_KEY, "not json");
    expect(await port.workspaceCreation(reservation)).toBe("unverified");
    setWorkspaceMeta(reservation.nativeWorkspaceId, HOST_OPERATION_META_KEY,
      JSON.stringify({ operationId: randomUUID(), workspaceId: reservation.workspaceId }));
    expect(await port.workspaceCreation(reservation)).toBe("unverified");
    setWorkspaceMeta(reservation.nativeWorkspaceId, HOST_OPERATION_META_KEY,
      JSON.stringify({ operationId: reservation.operationId, workspaceId: reservation.workspaceId }));
    expect(await port.workspaceCreation(reservation)).toBe("complete");
  });

  it("leaves a create unresolved when its repository moved", async () => {
    const w = world();
    const { port, reservation } = await created(w);
    fs.renameSync(w.repo, `${w.repo}-moved`);
    expect(await port.workspaceCreation(reservation)).toBe("unverified");
  });

  it("refuses a linked repository container before reading it", async () => {
    const w = world();
    const { port, wsPath } = await created(w);
    const container = path.dirname(wsPath);
    const outside = path.join(w.t, "outside-list");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret-name"), "");
    fs.renameSync(container, path.join(w.t, "moved-container-list"));
    fs.symlinkSync(outside, container);
    probes.readdirs = [];
    await expect(createVia(port, "repo-1")).rejects.toThrow(/link or file/);
    expect(probes.readdirs.filter(dir => dir === container || dir.startsWith(outside))).toEqual([]);
  });
});

describe("host Git is offline", () => {
  /** A blob:none partial clone of the world's remote whose fetches are recorded. */
  function partialClone(w: ReturnType<typeof world>) {
    git(w.remote, "config", "uploadpack.allowFilter", "true");
    const partial = path.join(w.t, "partial");
    git(w.t, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${w.remote}`, partial);
    git(partial, "config", "remote.origin.uploadpack", posixPath(path.join(w.t, "upload-pack")));
    return partial;
  }

  it("never lazily fetches a missing object in a partial clone, and refuses one for approval", async () => {
    const w = world();
    const partial = partialClone(w);
    await expect(runFile("git", ["cat-file", "-p", "HEAD:README.md"], { cwd: partial })).rejects.toBeTruthy();
    expect(() => runGitProbeSync(partial, "rev_parse", ["cat-file", "-p", "HEAD:README.md"])).toThrow();
    expect(fs.existsSync(w.contacted)).toBe(false);
    expect(() => w.repositories.approve("partial", partial)).toThrow(/partial clone/);

    // The same read outside the host does fetch: the check above is meaningful.
    git(partial, "cat-file", "-p", "HEAD:README.md");
    expect(fs.existsSync(w.contacted)).toBe(true);
  });

  it("refuses an approved repository that later becomes a partial clone, before any Git runs in it", async () => {
    const w = world();
    w.repositories.approve("repo-1", w.repo);
    git(w.repo, "config", "remote.origin.promisor", "true");
    git(w.repo, "config", "extensions.partialClone", "origin");
    const port = new RealHostEnginePort(w.repositories, () => {});
    expect(port.repositoryApproved("repo-1")).toBe(false);
    await expect(createVia(port, "repo-1")).rejects.toThrow(/partial clone/);
    expect(fs.readdirSync(path.join(w.profile, "workspaces"))).toEqual([]);
    expect(fs.existsSync(w.contacted)).toBe(false);
  });

  it("checks an ordinary repository without running Git, so a busy computer can't fail it", () => {
    const w = world();
    const PATH = process.env.PATH;
    process.env.PATH = path.join(w.t, "no-programs");
    try {
      w.repositories.approve("repo-1", w.repo);
      expect(w.repositories.root("repo-1")).toBe(w.repo);
      expect(w.repositories.isActive("repo-1")).toBe(true);
    } finally { process.env.PATH = PATH; }
  });

  it("still asks Git about a repository whose settings include another file or name a promisor", () => {
    const w = world();
    git(w.repo, "config", "remote.include.url", "https://example.invalid/promisor.git");
    w.repositories.approve("repo-1", w.repo);
    fs.writeFileSync(path.join(w.repo, ".git", "extra"), "[Remote \"origin\"]\n\tPromisor = true\n");
    git(w.repo, "config", "include.path", "extra");
    expect(() => w.repositories.root("repo-1")).toThrow(/partial clone/);
    git(w.repo, "config", "--unset", "include.path");
    expect(w.repositories.root("repo-1")).toBe(w.repo);
  });

  it.skipIf(process.platform === "win32")("says Git was too slow, never that the folder changed", () => {
    const w = world();
    git(w.repo, "config", "include.path", "extra");
    w.repositories.approve("repo-1", w.repo);
    const slow = path.join(w.t, "slow");
    fs.mkdirSync(slow);
    fs.writeFileSync(path.join(slow, "git"), "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = slow;
    try { expect(() => w.repositories.root("repo-1")).toThrow(/Git took too long/); } finally { process.env.PATH = PATH; }
    expect(w.repositories.root("repo-1")).toBe(w.repo);
  }, 20_000);

  it("drops inherited Git overrides from every host Git child, synchronous probes included", async () => {
    const w = world();
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "zeros.envcanary";
    process.env.GIT_CONFIG_VALUE_0 = "env";
    process.env.GIT_DIR = path.join(w.t, "seed", ".git");
    const env = gitProcessOptions().env;
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");
    expect(runGitProbeSync(w.repo, "rev_parse", ["config", "--get", "zeros.envcanary"], { expectedExitCodes: [1] })).toBe("");
    // Git for Windows prints forward slashes.
    expect(path.resolve(runGitProbeSync(w.repo, "rev_parse", ["rev-parse", "--show-toplevel"]).trim())).toBe(w.repo);
    expect((await runFile("git", ["config", "--get", "zeros.envcanary"], { cwd: w.repo }).then(r => r.stdout, () => "")).trim()).toBe("");
  });

  it("honours only an index the engine names, never an inherited one", async () => {
    const w = world();
    // An inherited alternate index that knows nothing: every tracked file would look untracked.
    const inherited = path.join(w.t, "inherited-index");
    process.env.GIT_INDEX_FILE = inherited;
    try {
      expect(gitProcessOptions().env.GIT_INDEX_FILE).toBeUndefined();
      expect(runGitProbeSync(w.repo, "rev_parse", ["ls-files"]).trim()).not.toBe("");
      expect((await runFile("git", ["ls-files"], { cwd: w.repo })).stdout.trim()).not.toBe("");
      expect(fs.existsSync(inherited)).toBe(false);
      // A scratch index the engine names is used.
      const scratch = path.join(w.t, "scratch-index");
      await runFile("git", ["read-tree", "--empty"], { cwd: w.repo, gitIndexFile: scratch });
      expect(fs.existsSync(scratch)).toBe(true);
      expect((await runFile("git", ["ls-files"], { cwd: w.repo, gitIndexFile: scratch })).stdout.trim()).toBe("");
    } finally {
      delete process.env.GIT_INDEX_FILE;
    }
  });
});

/** Everything recovery could change: folders and files (links by target), refs and worktree registrations. */
function diskState(roots: string[], repos: string[]) {
  const tree: Record<string, string> = {};
  const walk = (current: string) => {
    let fd: number;
    try {
      fd = fs.openSync(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "ELOOP") throw error;
      tree[current] = `link:${fs.readlinkSync(current)}`;
      return;
    }
    try {
      if (fs.fstatSync(fd).isDirectory()) {
        tree[current] = "dir";
        for (const name of fs.readdirSync(current).sort()) walk(path.join(current, name));
      } else tree[current] = `file:${fs.readFileSync(fd).toString("base64")}`;
    } finally {
      fs.closeSync(fd);
    }
  };
  for (const root of roots) walk(root);
  const refs = Object.fromEntries(repos.map(repo => [repo, [
    git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
    git(repo, "worktree", "list", "--porcelain"),
  ]]));
  return { tree, refs };
}

describe("host startup recovery", () => {
  /** The journal a host create writes: automation off, so nothing to seed, provision or hand to a chat. */
  const HOST_PAYLOAD = { copyPaths: [], symlinkPaths: [], seedFiles: false };
  async function interrupted(
    w: ReturnType<typeof world>,
    journal: { phase?: string; payload?: Record<string, unknown> } = {},
  ) {
    w.repositories.approve("repo-1", w.repo);
    const port = new RealHostEnginePort(w.repositories, () => {});
    const bindings = new HostWorkspaceBindings(host!.hostDb);
    const reservation = bindings.reserve({
      operationId: randomUUID(), workspaceId: randomUUID(), hostId: HOST, profileId: PROFILE,
      repositoryId: "repo-1", nativeWorkspaceId: port.allocateNativeWorkspaceId("task"),
    });
    await port.createWorkspace({ ...reservation });
    const ws = getWorkspaceById(reservation.nativeWorkspaceId)!;
    // The run stopped after Git made the checkout and before the create finished.
    beginWorkspaceLifecycle({
      workspaceId: ws.id, operation: "create", phase: (journal.phase ?? "worktree-created") as WorkspaceLifecycleJournal["phase"],
      sourcePath: ws.path, targetPath: ws.path,
      sourceBranch: ws.branch, targetBranch: ws.branch, createFrom: null, archiveSnapshot: null, archivedHead: null,
      adaptations: [], payload: journal.payload ?? HOST_PAYLOAD, includeBranch: true, startedAt: Date.now(),
    });
    probes.seeds.length = 0;
    const recover = (reservations: { unboundReservations: HostWorkspaceBindings["unboundReservations"] } = bindings) =>
      recoverHostWorkspaceCreates({ hostId: HOST, profileId: PROFILE, reservations, repositories: w.repositories });
    return { reservation, ws, recover };
  }

  /** Recovery that must leave everything as it was: the journal, the row, the folders and every ref. */
  async function expectUntouched(ws: Workspace, run: () => Promise<unknown>, roots: string[], repos: string[]) {
    const before = diskState(roots, repos);
    const journal = getWorkspaceLifecycle(ws.id);
    expect(await run()).toEqual({ recovered: 0, failed: 0, untouched: 1 });
    expect(diskState(roots, repos)).toEqual(before);
    expect(getWorkspaceLifecycle(ws.id)).toEqual(journal);
    expect(getWorkspaceById(ws.id)).toEqual(ws);
  }

  it("rolls back an interrupted create once it is proven this profile's own", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w);
    expect(fs.existsSync(ws.path)).toBe(true);
    expect(await recover()).toEqual({ recovered: 1, failed: 0, untouched: 0 });
    expect(getWorkspaceLifecycle(ws.id)).toBeNull();
    expect(fs.existsSync(ws.path)).toBe(false);
    expect(git(w.repo, "worktree", "list", "--porcelain")).not.toContain(ws.path);
  });

  it("leaves an interrupted create untouched when its repository was replaced", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w);
    const moved = `${w.repo}-moved`;
    fs.renameSync(w.repo, moved);
    fs.mkdirSync(w.repo);
    git(w.repo, "init", "-q", "-b", "main");
    await expectUntouched(ws, recover, [path.join(w.profile, "workspaces"), w.repo, moved], [w.repo, moved]);
  });

  it("leaves an interrupted create untouched when its operation marker is another's", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w);
    setWorkspaceMeta(ws.id, HOST_OPERATION_META_KEY, JSON.stringify({ operationId: randomUUID(), workspaceId: randomUUID() }));
    await expectUntouched(ws, recover, [path.join(w.profile, "workspaces"), w.repo], [w.repo]);
  });

  it("leaves an interrupted create untouched when its checkout is now a link", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w);
    const elsewhere = path.join(path.dirname(ws.path), "elsewhere-checkout");
    fs.renameSync(ws.path, elsewhere);
    fs.symlinkSync(elsewhere, ws.path);
    await expectUntouched(ws, recover, [path.join(w.profile, "workspaces"), w.repo], [w.repo]);
    expect(fs.lstatSync(ws.path).isSymbolicLink()).toBe(true);
  });

  it("rolls a finished host create forward without seeding", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w, { phase: "work-applied" });
    expect(await recover()).toEqual({ recovered: 1, failed: 0, untouched: 0 });
    expect(getWorkspaceLifecycle(ws.id)).toBeNull();
    expect(fs.existsSync(ws.path)).toBe(true);
    expect(probes.seeds).toEqual([]);
  });

  it("leaves an entry whose phase is not a host create phase untouched", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w, { phase: "archive-script-started" });
    await expectUntouched(ws, recover, [path.join(w.profile, "workspaces"), w.repo], [w.repo]);
    expect(probes.seeds).toEqual([]);
  });

  it("leaves an entry that asks for seeding untouched and never seeds", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w, { phase: "work-applied", payload: { ...HOST_PAYLOAD, seedFiles: true } });
    await expectUntouched(ws, recover, [path.join(w.profile, "workspaces"), w.repo], [w.repo]);
    expect(probes.seeds).toEqual([]);
  });

  it.each([
    ["copy", { copyPaths: [".env"] }],
    ["symlink", { symlinkPaths: ["node_modules"] }],
  ])("leaves an entry that asks for %s provisioning untouched", async (_kind, provisioning) => {
    const w = world();
    const { ws, recover } = await interrupted(w, { phase: "work-applied", payload: { ...HOST_PAYLOAD, ...provisioning } });
    await expectUntouched(ws, recover, [path.join(w.profile, "workspaces"), w.repo], [w.repo]);
    expect(probes.seeds).toEqual([]);
  });

  it("leaves an entry that carries an optimistic chat untouched", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w, { payload: { ...HOST_PAYLOAD, optimisticChatId: randomUUID() } });
    await expectUntouched(ws, recover, [path.join(w.profile, "workspaces"), w.repo], [w.repo]);
    expect(probes.seeds).toEqual([]);
  });

  it("leaves a journal entry with no reservation of this profile untouched", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w);
    await expectUntouched(ws, () => recover({ unboundReservations: () => [] }), [path.join(w.profile, "workspaces"), w.repo], [w.repo]);
  });

  it("refuses to start when the journal can't be read, rather than reading it as empty", async () => {
    const w = world();
    const { ws, recover } = await interrupted(w);
    const db = openZerosDb();
    db.exec("ALTER TABLE workspace_lifecycle_journal RENAME TO workspace_lifecycle_journal_hidden");
    try {
      const before = diskState([path.join(w.profile, "workspaces")], [w.repo]);
      await expect(recover()).rejects.toThrow(HostRecoveryError);
      expect(diskState([path.join(w.profile, "workspaces")], [w.repo])).toEqual(before);
    } finally {
      db.exec("ALTER TABLE workspace_lifecycle_journal_hidden RENAME TO workspace_lifecycle_journal");
    }
    expect(getWorkspaceLifecycle(ws.id)).not.toBeNull();
  });
});

describe("host shutdown drains accepted work", () => {
  it("keeps the profile owned until a create whose controller left has settled on the real port", async () => {
    const w = world();
    host!.release();
    host = null;
    let open!: () => void;
    let reached!: () => void;
    const opened = new Promise<void>(resolve => (open = resolve));
    const arrived = new Promise<void>(resolve => (reached = resolve));
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: profile => composeHostServices(profile, {
        hostId: HOST, profileId: PROFILE,
        createPort: (repositories, emit) => {
          const real = new RealHostEnginePort(repositories, emit);
          const create = real.createWorkspace.bind(real);
          real.createWorkspace = async input => {
            reached();
            await opened;
            return create(input);
          };
          return real;
        },
      }),
    });
    running.services.admin.approveRepository("repo-1", w.repo);
    const issued = running.services.admin.issueController({ repositories: { "repo-1": FULL } });
    const client = await Client.connect(running.services.transport.socketPath!);
    client.send(helloFrame(issued.controllerId, issued.secret));
    const welcome = await client.waitFor(frame => frame.type === "welcome");
    const request = operation(welcome.principal as RemotePrincipal, "workspace.create", repoDestination("repo-1"), {});
    client.send({ type: "operate", id: "create", ...request });
    await arrived;

    await client.close();
    const stopping = [running.stop(), running.stop()];
    await settle(50);
    // Another host can't take the profile while the create is still running.
    expect(() => acquireHostProfileLock(hostProfileLayout(w.profile))).toThrow(HostProfileBusyError);

    open();
    await Promise.all(stopping);
    host = openHostProfile({ root: w.profile });
    const receipt = host.hostDb.prepare("SELECT state, outcome FROM remote_receipts WHERE operation_id = ?")
      .get(request.request.operationId) as { state: string; outcome: string };
    expect(receipt.state).toBe("succeeded");
    const { workspaceId } = JSON.parse(receipt.outcome).result as { workspaceId: string };
    const binding = new HostWorkspaceBindings(host.hostDb).get(workspaceId)!;
    expect(getWorkspaceById(binding.nativeWorkspaceId)).not.toBeNull();
    expect(getWorkspaceLifecycle(binding.nativeWorkspaceId)).toBeNull();
  });
});

const EDITOR = [...FULL, "edit"] as typeof FULL;

/** A controller on a served host: admitted, with the calls a fixture turn needs. */
async function controllerOn(socketPath: string, controllerId: string, secret: string) {
  const client = await Client.connect(socketPath);
  client.send(helloFrame(controllerId, secret));
  const welcome = await client.waitFor(frame => frame.type === "welcome");
  const principal = welcome.principal as RemotePrincipal;
  const operate = async (name: string, destination: Parameters<typeof operation>[2], params: unknown) => {
    const result = await client.call("operate", operation(principal, name, destination, params));
    if (!result.ok) throw new Error(`${name} refused: ${result.reason}`);
    return result.result as Record<string, unknown>;
  };
  const read = (name: string, workspaceId: string, params: Record<string, unknown> = {}) =>
    client.call("read", { request: { principal, operation: name, destination: workspaceDestination(workspaceId), params } });
  /** Creates a workspace and a chat and starts the edit turn; answers its permission with Allow. */
  const editTurn = async () => {
    const { workspaceId } = await operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
    const chatId = randomUUID();
    await operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
    const { turnId } = await operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" }) as { turnId: string };
    const permission = (await client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "permission", 10_000) as unknown as EventFrame).event as { requestId: string; resolverEpoch: number };
    const answered = await client.call("answer", {
      request: {
        principal,
        answer: { destination: { hostId: HOST, workspaceId }, requestId: permission.requestId, resolverEpoch: permission.resolverEpoch, turnId, kind: "permission" },
        response: { decision: "allow" },
      },
    });
    expect(answered).toEqual({ ok: true, result: { answered: true } });
    return { workspaceId, chatId, turnId };
  };
  return { client, principal, operate, read, editTurn };
}

describe("a host-selected text provider", () => {
  it("allows only the approved controller to spend the selected login even with equal repository rights", async () => {
    const w = world();
    w.repositories.approve("repo-1", w.repo);
    const ids = { hostId: HOST, profileId: PROFILE };
    const controllers = new HostControllers(host!.hostDb, ids);
    const first = controllers.issue({ repositories: { "repo-1": FULL } });
    const second = controllers.issue({ repositories: { "repo-1": FULL } });
    host!.release();
    host = null;
    const execute = vi.fn(async () => ({ ok: true, text: "answer" }));
    const login = {
      source: "cloud", provider: "claude", model: "claude-haiku-4-5",
      grantId: randomUUID(), signer: generateDeviceKey().signer, expiresAt: Date.now() + 60_000,
      scope: { ...ids, controllerId: first.controllerId, grantEpoch: 1, repositoryId: "repo-1" }, execute,
    } as const;
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, ...ids }),
      composeServices: profile => composeHostServices(profile, {
        ...ids, createPort: (repos, emit) => new RealHostEnginePort(repos, emit, Date.now, devAgentLogin(login, emit)),
      }),
    });
    try {
      const path = running.services.transport.socketPath!;
      const a = await controllerOn(path, first.controllerId, first.secret);
      const b = await controllerOn(path, second.controllerId, second.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const created = await a.operate("workspace.create", repoDestination("repo-1"), {});
      const destination = workspaceDestination(created.workspaceId as string);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId } });
      const prompt = { chatId, prompt: "hello" };
      expect(await b.client.call("operate", operation(b.principal, "AGENT_PROMPT", destination, prompt))).toMatchObject({ ok: false });
      const denied = operation(b.principal, "AGENT_PROMPT", destination, prompt);
      expect(await running.services.adapter.operate(b.principal, denied.request, denied.params))
        .toMatchObject({ ok: false, reason: "capability-not-granted" });
      expect(hostDbOf(running).prepare("SELECT count(*) FROM host_prompt_queue").pluck().get()).toBe(0);
      expect(execute).not.toHaveBeenCalled();
      const op = operation(a.principal, "AGENT_PROMPT", destination, prompt);
      expect(await a.client.call("operate", op)).toMatchObject({ ok: true });
      await a.client.waitFor(f => f.type === "event" && (f as unknown as EventFrame).event.kind === "done");
      expect(await a.client.call("operate", op)).toMatchObject({ ok: true, replayed: true });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await running.stop();
    }
  });

  it("streams under one receipt, replays without starting twice and drains on shutdown", async () => {
    const w = world();
    host!.release();
    host = null;
    const started = vi.fn();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let stopped = false;
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: profile => composeHostServices(profile, {
        hostId: HOST, profileId: PROFILE,
        createPort: (repos, emit) => new RealHostEnginePort(repos, emit, Date.now, new HostTextTurns("claude", async function* (input) {
          started(input.prompt);
          yield "hello";
          await new Promise<void>(resolve => input.signal.addEventListener("abort", () => resolve(), { once: true }));
          stopped = true;
          await held;
        }, emit)),
      }),
    });
    const services = running.services;
    services.admin.approveRepository("repo-1", w.repo);
    const auth = services.admin.issueController({ repositories: { "repo-1": FULL } });
    const c = await controllerOn(services.transport.socketPath!, auth.controllerId, auth.secret);
    try {
      expect(await c.client.call("snapshot", {})).toMatchObject({ ok: true });
      const created = await c.operate("workspace.create", repoDestination("repo-1"), {});
      const destination = workspaceDestination(created.workspaceId as string);
      const chatId = randomUUID();
      expect(await c.operate("chats.upsert", destination, { chat: { chatId } })).toMatchObject({ chat: { agentId: "claude" } });
      const request = operation(c.principal, "AGENT_PROMPT", destination, { chatId, prompt: "test" });
      expect(await c.client.call("operate", request)).toMatchObject({ ok: true });
      await c.client.waitFor(f => f.type === "event" && (f as unknown as EventFrame).event.kind === "text");
      expect(await c.client.call("operate", request)).toMatchObject({ ok: true, replayed: true });
      expect(started.mock.calls).toEqual([["test"]]);
      await c.client.close();
      expect(stopped).toBe(false);
      const stopping = running.stop();
      await vi.waitFor(() => expect(stopped).toBe(true));
      expect(() => acquireHostProfileLock(hostProfileLayout(w.profile))).toThrow(HostProfileBusyError);
      release();
      await stopping;
    } finally {
      release();
      await running.stop();
    }
  });

  it("does not start or relabel a chat owned by another provider", async () => {
    const w = world();
    w.repositories.approve("a", w.repo);
    const emit = vi.fn();
    const port = new RealHostEnginePort(w.repositories, emit);
    const native = (await createVia(port, "a")).nativeWorkspaceId;
    await port.upsertChatIfOwnedOrAbsent(native, { chatId: "old" });
    const generate = vi.fn(async function* () { yield "unexpected"; });
    const other = new RealHostEnginePort(w.repositories, emit, Date.now, new HostTextTurns("claude", generate, emit));
    await expect(other.upsertChatIfOwnedOrAbsent(native, { chatId: "old" })).rejects.toThrow();
    await expect(other.startTurn({ nativeWorkspaceId: native, chatId: "old", turnId: "t", prompt: "hi", authorize: () => true })).rejects.toThrow();
    expect(getChat("old")?.agentId).toBe("fixture");
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("host shutdown drains controlled edits", () => {
  it("keeps the profile owned until a suspended edit whose controller left has settled, across concurrent stops", async () => {
    const w = world();
    host!.release();
    host = null;
    let open!: () => void;
    let reached!: () => void;
    const opened = new Promise<void>(resolve => (open = resolve));
    const arrived = new Promise<void>(resolve => (reached = resolve));
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: profile => composeHostServices(profile, {
        hostId: HOST, profileId: PROFILE,
        createPort: (repositories, emit) => {
          const real = new RealHostEnginePort(repositories, emit);
          const write = real.writeFixtureFile.bind(real);
          real.writeFixtureFile = async input => {
            reached();
            await opened;
            return write(input);
          };
          return real;
        },
      }),
    });
    running.services.admin.approveRepository("repo-1", w.repo);
    const issued = running.services.admin.issueController({ repositories: { "repo-1": EDITOR } });
    const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
    expect((await a.client.call("resume", {})).ok).toBe(true);
    const turn = await a.editTurn();
    await arrived;

    await a.client.close();
    const stopping = [running.stop(), running.stop()];
    await settle(50);
    // Another host can't take the profile while the edit is still suspended.
    expect(() => acquireHostProfileLock(hostProfileLayout(w.profile))).toThrow(HostProfileBusyError);

    open();
    await Promise.all(stopping);
    host = openHostProfile({ root: w.profile });
    const edit = host.hostDb.prepare("SELECT state FROM host_fixture_edits WHERE turn_id = ?").get(turn.turnId) as { state: string };
    expect(edit.state).toBe("written");
    const binding = new HostWorkspaceBindings(host.hostDb).get(turn.workspaceId)!;
    expect(fs.readFileSync(path.join(getWorkspaceById(binding.nativeWorkspaceId)!.path, "README.md"), "utf8")).toBe(FIXTURE_EDIT_CONTENT);
  });
});

describe("a served host starts a turn only while access still holds", () => {
  it("checks Run agent and Read again after the real port's ownership lookup, and starts no provider when the grant lapses there", async () => {
    const w = world();
    host!.release();
    host = null;
    const clock = { now: Date.now() };
    const expiresAt = clock.now + 60 * 60_000;
    let real!: RealHostEnginePort;
    let hostDb!: Parameters<typeof composeHostServices>[0]["hostDb"];
    let lookupsInStart = 0;
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: profile => {
        hostDb = profile.hostDb;
        return composeHostServices(profile, {
          hostId: HOST, profileId: PROFILE, now: () => clock.now,
          createPort: (repositories, emit) => {
            real = new RealHostEnginePort(repositories, emit, () => clock.now);
            const lookup = real.chatWorkspace.bind(real);
            const start = real.startTurn.bind(real);
            let starting = false;
            real.chatWorkspace = async chatId => {
              const found = await lookup(chatId);
              // The lookup inside the start outlasts the grant.
              if (starting) {
                lookupsInStart += 1;
                clock.now = expiresAt;
              }
              return found;
            };
            real.startTurn = async input => {
              starting = true;
              try {
                return await start(input);
              } finally {
                starting = false;
              }
            };
            return real;
          },
        });
      },
    });
    try {
      running.services.admin.approveRepository("repo-1", w.repo);
      const issued = running.services.admin.issueController({ repositories: { "repo-1": EDITOR }, expiresAt });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const chatId = randomUUID();
      await a.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
      const result = await a.client.call("operate", operation(a.principal, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" }));
      expect(result).toEqual({ ok: false, reason: "expired" });
      expect(lookupsInStart).toBe(1);
      expect(real.provider.invocations).toBe(0);
      // Nothing ran: the turn record is closed whole, so no gap after a restart.
      expect(hostDb.prepare("SELECT COUNT(*) AS n FROM host_transcript_turns").get()).toEqual({ n: 0 });
      expect(hostDb.prepare("SELECT COUNT(*) AS n FROM host_transcript").get()).toEqual({ n: 0 });
      await a.client.close();
    } finally {
      await running.stop();
    }
  });
});

describe("a served host runs the whole fixture proof on the real port", () => {
  it("edits with permission, shows a bounded diff, is visible to a second controller, and restores the transcript after a restart", async () => {
    const w = world();
    host!.release();
    host = null;
    const steps = {
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: (profile: Parameters<typeof composeHostServices>[0]) => composeHostServices(profile, { hostId: HOST, profileId: PROFILE }),
    };
    const running = await serveHost(steps);
    running.services.admin.approveRepository("repo-1", w.repo);
    const editor = running.services.admin.issueController({ repositories: { "repo-1": EDITOR } });
    const reader = running.services.admin.issueController({ repositories: { "repo-1": ["read"] } });
    const socketPath = running.services.transport.socketPath!;
    const a = await controllerOn(socketPath, editor.controllerId, editor.secret);
    const b = await controllerOn(socketPath, reader.controllerId, reader.secret);
    expect((await a.client.call("resume", {})).ok).toBe(true);
    expect((await b.client.call("resume", {})).ok).toBe(true);

    const turn = await a.editTurn();
    const doneOn = (client: Client) => client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done", 10_000);
    await doneOn(a.client);
    await doneOn(b.client);

    // The actual file change, in the workspace's own checkout.
    const native = new HostWorkspaceBindings(hostDbOf(running)).get(turn.workspaceId)!.nativeWorkspaceId;
    const checkout = getWorkspaceById(native)!.path;
    expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe(FIXTURE_EDIT_CONTENT);

    // A bounded diff, with repository-relative paths only, for any controller with Read.
    for (const who of [a, b]) {
      const diff = await who.read("git.diff", turn.workspaceId) as { ok: true; result: { files: Array<{ path: string }>; patch: string; truncated: boolean } };
      expect(diff.ok).toBe(true);
      expect(diff.result.files).toEqual([{ path: "README.md", additions: 1, deletions: 1 }]);
      expect(diff.result.patch).toContain(`+${FIXTURE_EDIT_CONTENT.trim()}`);
      expect(diff.result.truncated).toBe(false);
      expect(Buffer.byteLength(diff.result.patch)).toBeLessThanOrEqual(HOST_DIFF_LIMITS.maxBytes);
      expect(JSON.stringify(diff)).not.toContain(checkout);
    }

    // The second controller saw the turn's output live, and never its owner's permission prompt.
    const kinds = (client: Client) => client.events().map(frame => frame.event.kind);
    const textsOf = (client: Client) => client.events().flatMap(frame => frame.event.kind === "text" ? [frame.event.text] : []);
    const reported = ["Looking at the workspace.", "Permission allowed.", "Edited README.md.", "Done."];
    expect(textsOf(b.client)).toEqual(reported);
    expect(kinds(b.client)).not.toContain("permission");
    expect(kinds(a.client)).toContain("permission");
    await a.client.close();
    await b.client.close();
    await running.stop();

    // Restart: the transcript comes back from the host's own record.
    const restarted = await serveHost(steps);
    try {
      const again = await controllerOn(restarted.services.transport.socketPath!, reader.controllerId, reader.secret);
      const snapshot = await again.client.call("snapshot", {}) as { ok: true; result: { transcripts: Array<{ chatId: string; entries: Array<{ kind: string; text?: string }> }> } };
      expect(snapshot.ok).toBe(true);
      const restored = snapshot.result.transcripts.find(entry => entry.chatId === turn.chatId)!;
      expect(restored.entries.map(entry => [entry.kind, entry.text ?? null])).toEqual([
        ["user", "fix it"], ...reported.map(text => ["text", text]), ["done", null],
      ]);
      const window = await again.read("messages.window", turn.workspaceId, { chatId: turn.chatId }) as { ok: true; result: { entries: unknown[] } };
      expect(window.result.entries).toEqual(restored.entries);
      await again.client.close();
    } finally {
      await restarted.stop();
    }
    host = openHostProfile({ root: w.profile });
  });
});

describe("a served host refuses an edit its turn's owner isn't granted", () => {
  const REFUSED = { kind: "refused", capability: "edit", reason: "capability-not-granted" } as const;

  it("never offers the prompt, and shows one refusal live, on replay, in snapshots, in messages.window and after a restart", async () => {
    const w = world();
    host!.release();
    host = null;
    const steps = {
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: (profile: Parameters<typeof composeHostServices>[0]) => composeHostServices(profile, { hostId: HOST, profileId: PROFILE }),
    };
    const running = await serveHost(steps);
    running.services.admin.approveRepository("repo-1", w.repo);
    const runner = running.services.admin.issueController({ repositories: { "repo-1": FULL } });
    const reader = running.services.admin.issueController({ repositories: { "repo-1": ["read"] } });
    const socketPath = running.services.transport.socketPath!;
    const a = await controllerOn(socketPath, runner.controllerId, runner.secret);
    const b = await controllerOn(socketPath, reader.controllerId, reader.secret);
    expect((await a.client.call("resume", {})).ok).toBe(true);
    expect((await b.client.call("resume", {})).ok).toBe(true);

    const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
    const chatId = randomUUID();
    await a.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
    const { turnId } = await a.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" }) as { turnId: string };
    const doneOn = (client: Client) => client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done", 10_000);
    await doneOn(a.client);
    await doneOn(b.client);

    // Live: the owner gets no prompt to answer, and both controllers see exactly one refusal, before done.
    const kinds = (client: Client) => client.events().map(frame => frame.event.kind);
    const textsOf = (client: Client) => client.events().flatMap(frame => frame.event.kind === "text" ? [frame.event.text] : []);
    const refusal = { ...REFUSED, workspaceId, chatId, turnId };
    for (const who of [a, b]) {
      expect(kinds(who.client)).toEqual(["text", "refused", "text", "done"]);
      expect(who.client.events().map(frame => frame.event).filter(event => event.kind === "refused")).toEqual([refusal]);
      expect(textsOf(who.client)).toEqual(["Looking at the workspace.", "Done."]);
    }
    expect((await a.client.call("pending", {}) as { ok: true; result: { requests: unknown[] } }).result.requests).toEqual([]);
    // Nothing was written or claimed.
    const native = new HostWorkspaceBindings(hostDbOf(running)).get(workspaceId)!.nativeWorkspaceId;
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: getWorkspaceById(native)!.path, encoding: "utf8" })).toBe("");
    expect(hostDbOf(running).prepare("SELECT COUNT(*) AS n FROM host_fixture_edits").get()).toEqual({ n: 0 });

    // Replay after a reconnect, from before the turn.
    const first = b.client.events()[0];
    await b.client.close();
    const back = await controllerOn(socketPath, reader.controllerId, reader.secret);
    const resumed = await back.client.call("resume", { bootId: first.cursor.bootId, cursor: { ...first.cursor, sequence: first.cursor.sequence - 1 } });
    expect(resumed).toMatchObject({ ok: true, result: { replayed: 4 } });
    expect(back.client.events().map(frame => frame.event).filter(event => event.kind === "refused")).toEqual([refusal]);
    expect(kinds(back.client)).not.toContain("permission");
    await back.client.close();

    const expected = [
      ["user", null], ["text", "Looking at the workspace."], ["refused", "edit"], ["text", "Done."], ["done", null],
    ];
    type Entry = { kind: string; text?: string; capability?: string; reason?: string };
    const shape = (entries: Entry[]) => entries.map(entry => [entry.kind, entry.text === "fix it" ? null : entry.text ?? entry.capability ?? null]);
    const checkRecorded = async (who: Awaited<ReturnType<typeof controllerOn>>) => {
      const snapshot = await who.client.call("snapshot", {}) as { ok: true; result: { requests: unknown[]; transcripts: Array<{ chatId: string; entries: Entry[] }> } };
      expect(snapshot.ok).toBe(true);
      expect(snapshot.result.requests).toEqual([]);
      const recorded = snapshot.result.transcripts.find(entry => entry.chatId === chatId)!;
      expect(shape(recorded.entries)).toEqual(expected);
      expect(recorded.entries.find(entry => entry.kind === "refused")).toEqual({
        seq: 3, turnId, recordedAt: expect.any(Number), kind: "refused", capability: "edit", reason: "capability-not-granted",
      });
      const window = await who.read("messages.window", workspaceId, { chatId }) as { ok: true; result: { entries: unknown[] } };
      expect(window.result.entries).toEqual(recorded.entries);
    };
    // Snapshots and messages.window, for the owner and for a Read-only controller alike.
    const owner = await controllerOn(socketPath, runner.controllerId, runner.secret);
    await checkRecorded(owner);
    const readOnly = await controllerOn(socketPath, reader.controllerId, reader.secret);
    await checkRecorded(readOnly);
    await owner.client.close();
    await readOnly.client.close();
    await a.client.close();
    await running.stop();

    // Restart: the refusal comes back from the host's own record.
    const restarted = await serveHost(steps);
    try {
      const again = await controllerOn(restarted.services.transport.socketPath!, reader.controllerId, reader.secret);
      await checkRecorded(again);
      await again.client.close();
    } finally {
      await restarted.stop();
    }
    host = openHostProfile({ root: w.profile });
  });
});

function hostDbOf(running: { profile: unknown }) {
  return (running.profile as OpenHostProfile).hostDb;
}

describe("a served host runs the providers' own sessions", () => {
  const AGENT = [...FULL, "edit", "terminal"] as typeof FULL;

  /** A gateway that answers each prompt as the test scripts it, recording what the host asked. */
  function fakeGateway() {
    const state = {
      events: null as HostSessionEvents | null,
      opened: [] as Array<{ agentId: string; cwd: string; workspaceId: string; cliBinary: string; env: Record<string, string>; loaded?: ProviderBinding }>,
      /** Each session's variables with the mark by which the host finds what it leaves running. */
      marked: [] as Record<string, string>[],
      binding: undefined as ProviderBinding | undefined,
      /** What each turn gave its agent. */
      given: [] as string[][],
      answers: [] as unknown[],
      cancels: 0,
      finish: new Map<string, (reason: "end_turn" | "cancelled") => void>(),
      /** What the host changed on open sessions, and the models the provider's adapter lists. */
      changed: [] as string[],
      advertised: null as unknown[] | null,
      /** The options each session reports when it opens, as an ACP provider's do. */
      configOptions: undefined as AgentSessionConfigOption[] | undefined,
    };
    const unmarked = (all: Record<string, string>) => {
      // Windows has no marks: there Zeros doesn't look for what an agent left running.
      if (process.platform !== "win32") expect(all.ZEROS_AGENT_SESSION).toMatch(/^[0-9a-f]{32}\.[0-9a-f]{32}$/);
      state.marked.push(all);
      return Object.fromEntries(Object.entries(all).filter(([name]) => !/^(ZEROS_AGENT_|ZDOTDIR$|BASH_ENV$)/.test(name)));
    };
    const gateway: HostSessionGateway = {
      async newSession(agentId, { cwd, workspaceId, cliBinary, env }) {
        state.opened.push({ agentId, cwd, workspaceId, cliBinary, env: unmarked(env) });
        return { sessionId: `session-${state.opened.length}`, ...(state.binding ? { providerBinding: state.binding } : {}),
          ...(state.configOptions ? { configOptions: state.configOptions } : {}) };
      },
      async loadSession(agentId, binding, { cwd, workspaceId, cliBinary, env }) {
        state.opened.push({ agentId, cwd, workspaceId, cliBinary, env: unmarked(env), loaded: binding });
        return { executionId: `session-${state.opened.length}`, providerBinding: binding, ...(state.configOptions ? { configOptions: state.configOptions } : {}) };
      },
      prompt: (_agentId, sessionId, prompt) => {
        state.given.push(prompt.map(block => block.type === "text" ? block.text : block.type));
        return new Promise(resolve => state.finish.set(sessionId, stopReason => resolve({ stopReason })));
      },
      async cancel(_agentId, sessionId) { state.cancels += 1; state.finish.get(sessionId)?.("cancelled"); },
      async endSession() {},
      answerPermission(_id, response) { state.answers.push(response); return true; },
      answerQuestion() { return true; },
      async setMode(_agentId, sessionId, modeId) { state.changed.push(`mode:${sessionId}:${modeId}`); },
      async setModel(_agentId, sessionId, model) { state.changed.push(`model:${sessionId}:${model}`); },
      async updateConfig(_agentId, sessionId, env) { state.changed.push(`config:${sessionId}:${JSON.stringify(env)}`); },
      async currentAgentInitialize() { return state.advertised ? { protocolVersion: 1, _meta: { models: state.advertised } } as never : null; },
      async dispose() {},
    };
    const factory: HostGatewayFactory = ({ events }) => { state.events = events; return gateway; };
    return { state, factory, gateway };
  }

  async function served(w: ReturnType<typeof world>, tripwire = new CredentialTripwire(() => {}), fake = fakeGateway(), rows: RemoteAgentRow[] = [],
    agent = { provider: "claude", version: "2.1.341" }, terminals?: HostTerminals) {
    host?.release();
    host = null;
    // The pinned runtime: checked against its digest before each session opens.
    const executable = path.join(w.t, "agent-cli");
    fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
    const runtime = {
      ...agent, source: "installed", executable,
      sha256: createHash("sha256").update(fs.readFileSync(executable)).digest("hex"),
    };
    const inventory = { list: async () => ({ agents: rows, checkedAt: Date.now() }), runtime: () => runtime } as unknown as HostAgentInventory;
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: profile => composeHostServices(profile, {
        hostId: HOST, profileId: PROFILE,
        createPort: (repos, emit) => new RealHostEnginePort(repos, emit, Date.now, null, terminals, undefined, undefined, inventory, { gateway: fake.factory, tripwire }),
      }),
    });
    // A restarted host keeps the approval it had.
    if (!running.services.admin.listRepositories().some(row => row.repositoryId === "repo-1")) running.services.admin.approveRepository("repo-1", w.repo);
    return { running, fake, runtime, inventory };
  }

  it.each([42, null])("keeps host summaries in creation order across a rename with created_at = %s", async createdAt => {
    const { running } = await served(world());
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), { agentId: "claude" }) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const transcript = new HostTranscript(hostDbOf(running));
      const db = openZerosDb();
      const create = async (time: number | null, updated: number) => {
        const chatId = randomUUID();
        await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
        db.prepare("UPDATE chats SET created_at = ?, updated_at = ? WHERE id = ?").run(time, updated, chatId);
        transcript.append({ workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user", text: "hello" });
        return chatId;
      };
      const summaries = async (excludeChatId?: string) => {
        const result = await a.read("chats.summariesForFolder", workspaceId, excludeChatId ? { excludeChatId } : {});
        expect(result.ok).toBe(true);
        return (result.result as { summaries: { chatId: string }[] }).summaries.map(row => row.chatId);
      };
      expect(await summaries()).toEqual([]);
      const older = await create(createdAt, 1);
      expect(await summaries(older)).toEqual([]);
      const newer = await create(createdAt, 2);
      expect(await summaries()).toEqual([newer, older]);
      await a.operate("chats.upsert", destination, { chat: { chatId: older, title: "Renamed" } });
      expect(await a.read("chats.list", workspaceId)).toMatchObject({ result: { chats: [{ chatId: older }, { chatId: newer }] } });
      expect(await summaries()).toEqual([newer, older]);
      const zero = await create(0, 3);
      expect(await summaries()).toEqual(createdAt === null ? [zero, newer, older] : [newer, older, zero]);
      db.prepare("UPDATE chats SET archived = 1 WHERE id = ?").run(newer);
      expect(await summaries(zero)).toEqual([older]);
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("keeps a live session's commands with the sender and its original managed worktree", async () => {
    const { running, fake } = await served(world());
    try {
      const connect = async () => {
        const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
        const client = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
        expect(await client.client.call("read", { request: { principal: client.principal, operation: "session.capabilities",
          params: { announce: ["agent-sessions"] } } })).toMatchObject({ ok: true, result: { accepted: ["agent-sessions"] } });
        await client.client.call("snapshot", {});
        return client;
      };
      const a = await connect();
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const b = await connect();
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
      const { turnId } = await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "work" }) as { turnId: string };
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      const task = { chatId, turnId, taskId: "job" };
      const output = { output: "tail", totalBytes: 4, truncated: false };
      fake.gateway.readBackgroundTaskOutput = vi.fn(async () => ({ taskId: task.taskId, ...output }));
      fake.gateway.stopBackgroundTask = vi.fn(async () => {});
      fake.gateway.compactContext = vi.fn(async () => {});
      fake.state.events!.onSessionUpdate("claude", { sessionId: "session-1", update: { sessionUpdate: "background_tasks_update",
        tasks: [{ taskId: task.taskId, startedAt: 1, updatedAt: 1, name: "job" }], waiting: false } });
      const read = () => a.read("AGENT_BACKGROUND_TASK_OUTPUT", workspaceId, task);
      expect(await b.read("AGENT_BACKGROUND_TASK_OUTPUT", workspaceId, task)).toMatchObject({ ok: false });
      await expect(b.operate("AGENT_STOP_BACKGROUND_TASK", destination, task)).rejects.toThrow();
      expect(await read()).toEqual({ ok: true, result: { ...task, ...output } });
      const root = fake.state.opened[0]!.cwd;
      const link = path.join(root, ".git");
      fs.renameSync(link, link + ".held");
      try {
        expect(await read()).toMatchObject({ ok: false });
        await expect(a.operate("AGENT_STOP_BACKGROUND_TASK", destination, task)).rejects.toThrow();
      } finally {
        fs.renameSync(link + ".held", link);
      }
      expect(fake.gateway.readBackgroundTaskOutput).toHaveBeenCalledExactlyOnceWith("claude", "session-1", task.taskId);
      expect(await a.operate("AGENT_STOP_BACKGROUND_TASK", destination, task)).toEqual({ ...task, stopped: true });
      expect(fake.gateway.stopBackgroundTask).toHaveBeenCalledExactlyOnceWith("claude", "session-1", task.taskId);
      fake.state.finish.get("session-1")!("end_turn");
      await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done");
      await expect(b.operate("AGENT_COMPACT", destination, { chatId, turnId })).rejects.toThrow();
      expect(await a.operate("AGENT_COMPACT", destination, { chatId, turnId })).toEqual({ chatId, turnId, started: true });
      expect(fake.gateway.compactContext).toHaveBeenCalledExactlyOnceWith("claude", "session-1");
      await Promise.all([a.client.close(), b.client.close()]);
    } finally {
      await running.stop();
    }
  });

  it("ends what a finished turn left open once its device may no longer run it, and nobody else's", async () => {
    const { running, fake } = await served(world());
    const ended: string[] = [], commands: Array<{ over?: true }> = [];
    // Windows has no marks by which Zeros would find such a command.
    const marks = process.platform !== "win32", found = marks ? { over: true } : {};
    fake.gateway.endSession = async (_agentId, sessionId) => { ended.push(sessionId); };
    try {
      const chat = async () => {
        const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
        const device = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
        await device.client.call("snapshot", {});
        const { workspaceId } = await device.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
        const chatId = randomUUID(), destination = workspaceDestination(workspaceId), before = fake.state.opened.length;
        await device.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
        await device.operate("AGENT_PROMPT", destination, { chatId, prompt: "Run the tests in the background" });
        const sessionId = `session-${before + 1}`;
        await vi.waitFor(() => expect(fake.state.finish.has(sessionId)).toBe(true));
        fake.state.events!.onSessionUpdate("claude", { sessionId, update: { sessionUpdate: "background_tasks_update", waiting: true,
          tasks: [{ taskId: "job", name: "tests", startedAt: 1, updatedAt: 1 }] } });
        // Out of the agent's own processes, as a shell command that it leaves in the background.
        const env = fake.state.marked[before]!, command: { over?: true } = {};
        if (marks) spawn(process.platform === "darwin" ? "/bin/zsh" : "/bin/sh", ["-c", "sleep 300; :"], { env: { ...process.env, ...env }, detached: true, stdio: "ignore" }).once("exit", () => { command.over = true; });
        commands.push(command);
        fake.state.finish.get(sessionId)!("end_turn");
        await device.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done");
        return { controllerId: issued.controllerId, sessionId, close: () => device.client.close() };
      };
      const stolen = await chat(), kept = await chat();
      expect(ended).toEqual([]);
      running.services.admin.revokeController(stolen.controllerId);
      await vi.waitFor(() => expect(ended).toEqual([stolen.sessionId]));
      await vi.waitFor(() => expect(commands).toEqual([found, {}]), 10_000);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(ended).toEqual([stolen.sessionId]);
      expect(commands).toEqual([found, {}]);
      await Promise.all([stolen.close(), kept.close()]);
    } finally {
      await running.stop();
    }
    await vi.waitFor(() => expect(commands).toEqual([found, found]));
  });

  it.each(["continue", "create", "rename", "switch", "owner", "detach"])("keeps the turn and terminal through Git %s on the same worktree", async change => {
    const w = world();
    let end!: () => void;
    const terminals = new HostTerminals(() => ({ write() {}, resize() {}, kill() { end(); }, onData() {}, onExit(fn) { end = fn; } }));
    const { running, fake } = await served(w, undefined, undefined, undefined, undefined, terminals);
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": [...AGENT, "commit-local"] } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      await a.client.call("snapshot", {});
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
      const db = hostDbOf(running);
      const native = new HostWorkspaceBindings(db).get(workspaceId)!.nativeWorkspaceId;
      const { path: cwd, branch } = getWorkspaceById(native)!;
      const owner = (name: string) => db.prepare("SELECT workspace_id FROM host_workspace_refs WHERE repository_id=? AND kind='branch' AND name=?")
        .pluck().get("repo-1", name);
      if (change === "continue") {
        fs.writeFileSync(path.join(cwd, "README.md"), "ours");
        git(cwd, "commit", "-qam", "ours");
        fs.writeFileSync(path.join(w.repo, "README.md"), "theirs");
        git(w.repo, "commit", "-qam", "theirs");
        expect(() => git(cwd, "rebase", git(w.repo, "rev-parse", "HEAD"))).toThrow();
      }
      if (change === "owner") git(w.repo, "branch", "existing");
      if (change === "switch") await a.operate("git.createBranch", destination, { name: "mine", expectedHead: git(cwd, "rev-parse", "HEAD") });
      const terminal = await a.operate("PTY_CREATE", destination, { cols: 80, rows: 24 });
      const start = async () => {
        fake.state.finish.clear();
        const { turnId } = await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "work" });
        await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
        return async () => {
          fake.state.finish.get("session-1")!("end_turn");
          const done = await a.client.waitFor(frame => {
            if (frame.type !== "event") return false;
            const event = (frame as unknown as EventFrame).event;
            return event.kind === "done" && event.turnId === turnId;
          });
          expect(done).toMatchObject({ event: { turnId, stopReason: "end_turn" } });
        };
      };
      const finish = await start();
      switch (change) {
        case "continue":
          fs.writeFileSync(path.join(cwd, "README.md"), "resolution");
          git(cwd, "add", "README.md");
          git(cwd, "-c", "core.editor=true", "rebase", "--continue");
          break;
        case "create": git(cwd, "switch", "-qc", "feature"); break;
        case "rename": git(cwd, "branch", "-m", "better-name"); break;
        case "switch": git(cwd, "switch", "-q", "mine"); break;
        case "owner": git(cwd, "switch", "-q", "existing"); break;
        case "detach": git(cwd, "checkout", "-q", "--detach"); break;
      }
      await finish();
      expect(await a.read("PTY_LIST", workspaceId)).toMatchObject({ ok: true, result: { terminals: [terminal] } });
      expect(await a.read("git.status", workspaceId)).toMatchObject({ ok: true, result: { files: [] } });
      expect(await a.read("checkout.read", workspaceId, { path: "README.md" })).toMatchObject({ ok: true });
      const active = git(cwd, "branch", "--show-current");
      expect(await a.read("workspace.get", workspaceId)).toMatchObject({ ok: true, result: { branch: active } });
      if (active) {
        expect(getWorkspaceById(native)?.branch).toBe(active);
        expect(owner(active)).toBe(change === "owner" ? undefined : workspaceId);
      }
      if (change === "rename") expect(owner(branch)).toBeUndefined();
      if (change === "create") {
        git(cwd, "branch", "-m", "renamed-again");
        expect(await a.read("workspace.get", workspaceId)).toMatchObject({ ok: true, result: { branch: "renamed-again" } });
        expect(owner(active)).toBeUndefined();
        expect(owner("renamed-again")).toBe(workspaceId);
      }
      await (await start())();
      expect(fake.state.cancels).toBe(0);
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("runs a device's command in a terminal that only it knows, until it is shown", async () => {
    const w = world(), written: string[] = [];
    let end!: () => void, print!: (data: string) => void, token = "";
    const { running } = await served(w, undefined, undefined, undefined, undefined, new HostTerminals((_cwd, _size, _authorized, command) => {
      token = command!.token;
      return {
        write(data) {
          written.push(data);
          if (data === "\x03") print(`\x1b]7717;${token};130\x07$ `);
        },
        resize() {}, kill() { end(); }, onData(hear) { print = hear; }, onExit(hear) { end = hear; },
      };
    }));
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const other = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      const b = await controllerOn(running.services.transport.socketPath!, other.controllerId, other.secret);
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId), size = { cols: 80, rows: 24 };
      const { terminalId } = await a.operate("PTY_CREATE", destination, { ...size, command: "npm test" });
      expect(await a.read("PTY_LIST", workspaceId, { terminalId, command: true })).toEqual({ ok: true, result: { terminalId, output: "", next: 0, gap: false, start: "pending" } });
      print(`\x1b]7717;${token};start\x07ok\r\n`);
      expect(await a.read("PTY_LIST", workspaceId)).toEqual({ ok: true, result: { terminals: [] } });
      const output = { terminalId, output: "ok\r\n", next: 4, gap: false };
      expect(await a.read("PTY_LIST", workspaceId, { terminalId, after: 0, command: true })).toEqual({ ok: true, result: output });
      expect(await b.read("PTY_LIST", workspaceId, { terminalId, command: true })).toMatchObject({ ok: false });
      await expect(b.operate("PTY_CREATE", destination, { ...size, terminalId })).rejects.toThrow();
      // Ctrl+C takes two timer turns. A busy event loop can otherwise repeat Ctrl+Z between them.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await a.operate("PTY_KILL", destination, { terminalId, stop: true });
        expect(written).toEqual(["\x1a"]);
        await vi.advanceTimersByTimeAsync(100);
        expect(written).toEqual(["\x1a", "\x03"]);
        await vi.advanceTimersByTimeAsync(300);
        expect(written).toEqual(["\x1a", "\x03"]);
      } finally { vi.useRealTimers(); }
      expect(await a.read("PTY_LIST", workspaceId, { terminalId, command: true })).toEqual({ ok: true, result: { ...output, ended: { exitCode: 130, stopped: true } } });
      expect(await a.operate("PTY_CREATE", destination, { ...size, terminalId })).toEqual({ terminalId });
      expect(await a.read("PTY_LIST", workspaceId)).toEqual({ ok: true, result: { terminals: [{ terminalId }] } });
      await a.client.close(); await b.client.close();
    } finally {
      await running.stop();
    }
  });

  it.each(["terminal", "agent"])("allows rebase helpers (%s) only on the managed branch", async helper => {
    const w = world();
    let end!: () => void;
    const spawn = vi.fn(() => ({ write() {}, resize() {}, kill() { end(); }, onData() {}, onExit(fn: () => void) { end = fn; } }));
    const { running, fake } = await served(w, undefined, undefined, undefined, undefined, new HostTerminals(spawn));
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      await a.client.call("snapshot", {});
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
      const native = new HostWorkspaceBindings(hostDbOf(running)).get(workspaceId)!.nativeWorkspaceId;
      const cwd = getWorkspaceById(native)!.path;
      fs.writeFileSync(path.join(cwd, "README.md"), "ours");
      git(cwd, "commit", "-qam", "ours");
      fs.writeFileSync(path.join(w.repo, "README.md"), "theirs");
      git(w.repo, "commit", "-qam", "theirs");
      expect(() => git(cwd, "rebase", git(w.repo, "rev-parse", "HEAD"))).toThrow();
      const file = path.join(git(cwd, "rev-parse", "--absolute-git-dir"), "rebase-merge", "head-name");
      const name = fs.readFileSync(file);
      const start = () => helper === "agent" ? a.operate("AGENT_PROMPT", destination, { chatId, prompt: "resolve" })
        : a.operate("PTY_CREATE", destination, { cols: 80, rows: 24 });
      fs.writeFileSync(file, "refs/heads/main\n");
      await expect(start()).rejects.toThrow();
      fs.writeFileSync(file, name);
      expect(spawn).not.toHaveBeenCalled();
      expect(fake.state.opened).toHaveLength(0);
      await start();
      if (helper === "agent") await vi.waitFor(() => expect(fake.state.opened[0]?.cwd).toBe(cwd));
      else expect(spawn).toHaveBeenCalledWith(cwd, expect.anything(), expect.any(Function));
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("refuses a new prompt when Claude is missing or disallowed before saving it to the host queue", async () => {
    const { running, inventory } = await served(world());
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), { agentId: "claude" }) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
      vi.spyOn(inventory, "runtime").mockReturnValue(undefined);
      const op = operation(a.principal,"AGENT_PROMPT",destination,{ chatId, prompt: "hello" });
      expect(await running.services.adapter.operate(a.principal,op.request,op.params))
        .toMatchObject({ ok: false, reason: "failed", error: { code: "agent-unavailable" } });
      expect(hostDbOf(running).prepare("SELECT count(*) FROM host_prompt_queue").pluck().get()).toBe(0);
      await a.client.close();
    } finally { await running.stop(); }
  });

  it("runs a chat's provider in the managed checkout, with prompts answered by the turn's owner", async () => {
    const w = world();
    const { running, fake, runtime } = await served(w);
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), { agentId: "claude" }) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const native = new HostWorkspaceBindings(hostDbOf(running)).get(workspaceId)!.nativeWorkspaceId;
      expect(getWorkspaceById(native)).toMatchObject({ agentId: "fixture" });
      // A new chat names its provider; a saved one keeps it.
      expect(await a.client.call("operate", operation(a.principal, "chats.upsert", destination, { chat: { chatId: randomUUID() } })))
        .toMatchObject({ ok: false });
      expect(await a.client.call("operate", operation(a.principal, "chats.upsert", destination, { chat: { chatId: randomUUID(), agentId: "another-agent" } })))
        .toEqual({ ok: false, reason: "invalid-params" });
      const chatId = randomUUID();
      expect(await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } })).toMatchObject({ chat: { agentId: "claude" } });
      expect(await a.operate("chats.upsert", destination, { chat: { chatId, title: "Tests" } })).toMatchObject({ chat: { agentId: "claude", title: "Tests" } });
      expect(await a.client.call("operate", operation(a.principal, "chats.upsert", destination, { chat: { chatId, agentId: "codex" } })))
        .toMatchObject({ ok: false });

      const { turnId } = await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "run the tests" }) as { turnId: string };
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      expect(fake.state.opened).toEqual([{
        agentId: "claude", cwd: getWorkspaceById(native)!.path, workspaceId: native, cliBinary: runtime.executable,
        env: { ...CLAUDE_HOST_ENV, ZEROS_PERMISSION_MODE: "default" },
      }]);
      fake.state.events!.onSessionUpdate("claude", { sessionId: "session-1", turnId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running them." } } });
      fake.state.events!.onPermissionRequest("claude", "perm-1", {
        sessionId: "session-1", toolCall: {
          toolCallId: "t", title: "Bash", kind: "other",
          rawInput: { command: `npm test --prefix ${getWorkspaceById(native)!.path}/web`, description: "Run the tests" },
        },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }],
      });
      const permission = (await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "permission") as unknown as EventFrame)
        .event as { requestId: string; resolverEpoch: number; title: string };
      // The approver reads the command exactly as it will run, and the model's words only after it.
      expect(permission.title).toBe(`Bash: npm test --prefix ${getWorkspaceById(native)!.path}/web\nAgent's description: Run the tests`);
      expect(await a.client.call("answer", { request: {
        principal: a.principal,
        answer: { destination: { hostId: HOST, workspaceId }, requestId: permission.requestId, resolverEpoch: permission.resolverEpoch, turnId, kind: "permission" },
        response: { decision: "allow" },
      } })).toEqual({ ok: true, result: { answered: true } });
      expect(fake.state.answers).toEqual([{ outcome: { outcome: "selected", optionId: "yes" } }]);
      fake.state.finish.get("session-1")!("end_turn");
      const done = (await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done") as unknown as EventFrame).event;
      expect(done).toMatchObject({ turnId, stopReason: "end_turn" });
      const text = a.client.events().map(frame => frame.event).filter(event => event.kind === "text");
      expect(text).toMatchObject([{ text: "Running them." }]);
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("resumes a chat's provider session after the host restarts, keeping its binding through a rename", async () => {
    const w = world();
    const fake = fakeGateway();
    fake.state.binding = { version: 1, providerId: "claude", kind: "native", resumeId: "claude-native-1" };
    const first = await served(w, undefined, fake);
    let chatId = "";
    let workspaceId = "";
    const issued = first.running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
    const turn = async (running: typeof first.running) => {
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      if (!workspaceId) {
        ({ workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), { agentId: "claude" }) as { workspaceId: string });
        chatId = randomUUID();
        await a.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId, agentId: "claude" } });
      }
      const opened = fake.state.opened.length;
      const { turnId } = await a.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go on" }) as { turnId: string };
      await vi.waitFor(() => expect(fake.state.opened.length).toBe(opened + 1));
      fake.state.finish.get(`session-${opened + 1}`)!("end_turn");
      await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done"
        && (frame as unknown as EventFrame).event.turnId === turnId);
      return a;
    };
    try {
      const a = await turn(first.running);
      expect(fake.state.opened[0]).not.toHaveProperty("loaded");
      expect(getChat(chatId)?.providerBinding).toEqual(fake.state.binding);
      // Renaming the chat keeps the binding the host's session wrote.
      await a.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId, title: "Renamed" } });
      expect(getChat(chatId)?.providerBinding).toEqual(fake.state.binding);
      await a.client.close();
    } finally {
      await first.running.stop();
    }
    const second = await served(w, undefined, fake);
    try {
      const a = await turn(second.running);
      const native = new HostWorkspaceBindings(hostDbOf(second.running)).get(workspaceId)!.nativeWorkspaceId;
      expect(fake.state.opened[1]).toEqual({
        agentId: "claude", cwd: getWorkspaceById(native)!.path, workspaceId: native, cliBinary: second.runtime.executable,
        env: { ...CLAUDE_HOST_ENV, ZEROS_PERMISSION_MODE: "default" }, loaded: fake.state.binding,
      });
      // Only the host's sentence would say a resume failed; this one didn't.
      expect(a.client.events().map(frame => frame.event).filter(event => event.kind === "text")).toEqual([]);
      await a.client.close();
    } finally {
      await second.running.stop();
    }
  });

  it("goes on from an earlier message with a new session that knows only what the chat still says, also after a restart", async () => {
    const w = world(), fake = fakeGateway();
    fake.state.binding = { version: 1, providerId: "claude", kind: "native", resumeId: "claude-native-1" };
    const chatId = randomUUID();
    let workspaceId = "", grant: { controllerId: string; secret: string };
    const open = async (running: Awaited<ReturnType<typeof served>>["running"]) => {
      grant ??= running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, grant.controllerId, grant.secret);
      expect(await a.client.call("read", { request: { principal: a.principal, operation: "session.capabilities", params: { announce: ["agent-sessions", "authority", "chat-rewinds"] } } })).toMatchObject({ ok: true });
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const say = async (prompt: string, rewinds?: { from: number; lastPrompt: number }) => {
        const opened = fake.state.given.length;
        const { turnId } = await a.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt, ...(rewinds && { rewinds }) }) as { turnId: string };
        await vi.waitFor(() => expect(fake.state.given.length).toBe(opened + 1));
        fake.state.events!.onSessionUpdate("claude", { sessionId: [...fake.state.finish.keys()].at(-1)!, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Answer to ${prompt}` } } });
        fake.state.finish.get([...fake.state.finish.keys()].at(-1)!)!("end_turn");
        await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done" && (frame as unknown as EventFrame).event.turnId === turnId);
        return fake.state.given.at(-1)!;
      };
      return { ...a, say };
    };
    const first = await served(w, undefined, fake);
    let rewindId: string;
    try {
      const a = await open(first.running);
      ({ workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), { agentId: "claude" }) as { workspaceId: string });
      await a.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId, agentId: "claude" } });
      expect([await a.say("one"), await a.say("two")]).toEqual([["one"], ["two"]]);
      const [before, edited, ...rest] = await a.say("three", { from: 4, lastPrompt: 4 });
      expect([before!.match(/<user>.*|<assistant>.*/g), edited, rest]).toEqual([["<user>one</user>", "<assistant>Answer to one</assistant>"], "three", []]);
      // The chat's new session is taken up again like any other.
      expect(await a.say("four")).toEqual(["four"]);
      ({ rewindId } = await a.operate("chats.rewind", workspaceDestination(workspaceId), { chatId, at: { from: 10, lastPrompt: 10 } }) as { rewindId: string });
      expect(getChat(chatId)?.providerBinding).toBeNull();
      await a.client.close();
    } finally { await first.running.stop(); }
    const second = await served(w, undefined, fake);
    try {
      const a = await open(second.running);
      expect(await a.operate("chats.undoRewind", workspaceDestination(workspaceId), { chatId, rewindId })).toEqual({ state: "undone" });
      const [before, next] = await a.say("five");
      expect([before!.match(/<user>.*/g), next]).toEqual([["<user>one</user>", "<user>three</user>", "<user>four</user>"], "five"]);
      expect(fake.state.opened.some(session => session.loaded)).toBe(false);
      await a.client.close();
    } finally { await second.running.stop(); }
  });

  it("refuses choices and provider detection when access ends during chat lookup", async () => {
    const w = world();
    w.repositories.approve("repo-1", w.repo);
    const list = vi.fn(async () => ({ agents: [], checkedAt: Date.now() }));
    const port = new RealHostEnginePort(w.repositories, () => {}, Date.now, null, undefined, undefined, undefined,
      { list, runtime: () => undefined } as unknown as HostAgentInventory,
      { gateway: fakeGateway().factory, tripwire: new CredentialTripwire(() => {}) });
    const { nativeWorkspaceId: native } = await createVia(port, "repo-1");
    const chatId = randomUUID();
    await port.upsertChatIfOwnedOrAbsent(native, { chatId, agentId: "claude" });
    expect(await port.setChatMode!(native, chatId, "plan")).toBe("saved");
    let allowed = true;
    const start = port.startTurn({
      scope: { hostId: HOST, profileId: PROFILE, controllerId: randomUUID(), grantEpoch: 1, repositoryId: "repo-1" },
      nativeWorkspaceId: native, chatId, turnId: randomUUID(), prompt: "hello", authorize: () => allowed, mayRunCommand: () => true,
    });
    const mode = port.setChatMode!(native, chatId, "default", { authorize: () => allowed });
    const model = port.setChatModel!(native, chatId, null, { authorize: () => allowed });
    allowed = false;
    expect(await Promise.all([mode, model])).toEqual(["not-available", "not-available"]);
    expect(getChat(chatId)?.lastModeId).toBe("plan");
    expect(await start).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });

  it("gives a turn the listed name only for a checkout where Git has none", async () => {
    const w = world(), gitAuthor = { name: "Cleo", email: "cleo@example.invalid" };
    w.repositories.approve("repo-1", w.repo);
    for (const name of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"]) vi.stubEnv(name, w.home);
    const start = vi.spyOn(HostAgentSessions.prototype, "start").mockResolvedValue(true);
    onTestFinished(() => { vi.unstubAllEnvs(); start.mockRestore(); });
    const port = new RealHostEnginePort(w.repositories, () => {}, Date.now, null, undefined, undefined, undefined,
      { list: async () => ({ agents: [], checkedAt: Date.now() }), runtime: () => ({}) } as unknown as HostAgentInventory,
      { gateway: fakeGateway().factory, tripwire: new CredentialTripwire(() => {}) });
    const { nativeWorkspaceId: native } = await createVia(port, "repo-1"), chatId = randomUUID();
    await port.upsertChatIfOwnedOrAbsent(native, { chatId, agentId: "claude" });
    const given = async () => {
      expect(await port.startTurn({ scope: { hostId: HOST, profileId: PROFILE, controllerId: randomUUID(), grantEpoch: 1, repositoryId: "repo-1" }, nativeWorkspaceId: native, chatId, turnId: randomUUID(), prompt: "hello", gitAuthor, authorize: () => true, mayRunCommand: () => true })).toBe(true);
      return start.mock.lastCall![0];
    };
    const config = (...args: string[]) => execFileSync("git", ["-C", w.repo, "config", ...args]);
    config("user.name", "Work"); config("user.email", "work@example.invalid");
    expect((await given()).gitAuthor).toBeUndefined();
    config("--unset", "user.name"); config("--unset", "user.email");
    expect(await given()).toMatchObject({ gitAuthor, gitActor: undefined });
    fs.writeFileSync(path.join(w.home, ".gitconfig"), "[user]\n\tname = Ann\n\temail = ann@example.invalid\n");
    expect((await given()).gitAuthor).toBeUndefined();
  });

  it("makes a new chat with its mode, model and settings, leaves those of one that is there, and knows an agent before its chat", async () => {
    const w = world();
    w.repositories.approve("repo-1", w.repo);
    const port = new RealHostEnginePort(w.repositories, () => {}, Date.now, null, undefined, undefined, undefined,
      { list: async () => ({ agents: [], checkedAt: Date.now() }), runtime: (provider: string) => provider === "claude" ? {} : undefined } as unknown as HostAgentInventory,
      { gateway: fakeGateway().factory, tripwire: new CredentialTripwire(() => {}) });
    const { nativeWorkspaceId: native } = await createVia(port, "repo-1"), chatId = randomUUID(), choice = { modeId: "plan", modelId: "claude-opus", effort: "high", speed: "ultrafast" } as const;
    expect([await port.agentAvailable(chatId, "claude"), await port.agentAvailable(chatId, "codex"), await port.agentAvailable(chatId)]).toEqual([true, false, false]);
    // Only by the whole ID, with or without the mark for a long context, and a provider that has listed none yet may have any.
    expect(await Promise.all((["claude/claude-haiku-5-5", "claude/claude-haiku-5-5[1m]", "claude/haiku", "opencode/haiku"]).map(id => port.modelThere(id.split("/")[0]!, id.split("/")[1]!)))).toEqual(["claude-haiku-5-5", "claude-haiku-5-5", null, "haiku"]);
    // An effort only by the name its model has for it. A model that has none takes none, and neither does one that nobody has listed.
    expect(await Promise.all(([["claude", "claude-opus-5-5", "high"], ["claude", "claude-opus-5-5[1m]", "high"], ["claude", "claude-opus-5-5", "highest"], ["claude", "claude-opus-5-5", "ultracode"], ["claude", "claude-haiku-4-5", "high"], ["opencode", "haiku", "high"]] as const).map(([provider, model, effort]) => port.modelThere(provider, model, effort))))
      .toEqual(["claude-opus-5-5", "claude-opus-5-5", null, null, null, null]);
    await port.upsertChatIfOwnedOrAbsent(native, { chatId, agentId: "claude", choice });
    expect(port.chatChoice(chatId)).toEqual(choice);
    await port.upsertChatIfOwnedOrAbsent(native, { chatId, agentId: "claude", choice: { modeId: "default", modelId: null } });
    expect(port.chatChoice(chatId)).toEqual(choice);
  });

  it("looks again before it refuses a message, since what kept an agent from starting may be over", async () => {
    const w = world(), asked: object[] = [];
    // As the real list does it: what it found counts for a while, unless somebody asks for a newer look.
    let found = false, there = false;
    const port = new RealHostEnginePort(w.repositories, () => {}, Date.now, null, undefined, undefined, undefined,
      { list: async (params: { refresh?: boolean } = {}) => { asked.push(params); if (params.refresh) found = there; return { agents: [], checkedAt: Date.now() }; },
        runtime: () => found ? {} : undefined } as unknown as HostAgentInventory,
      { gateway: fakeGateway().factory, tripwire: new CredentialTripwire(() => {}) });
    // The disk was full when it looked.
    expect(await port.agentAvailable(randomUUID(), "claude")).toBe(false);
    there = true;
    expect([await port.agentAvailable(randomUUID(), "claude"), await port.agentAvailable(randomUUID(), "claude", true)]).toEqual([true, true]);
    // One that is there needs no second look.
    asked.length = 0;
    await port.agentAvailable(randomUUID(), "claude");
    expect(asked).toEqual([{ forLaunch: true }]);
  });

  it("saves a chat's mode and model for its next turn, keeps them through a rename, and lists what may be chosen", async () => {
    const w = world();
    const fake = fakeGateway();
    const row: RemoteAgentRow = {
      provider: "claude", installed: null, runtime: { source: "installed", version: "2.1.341", supported: true }, signIn: "signed-in",
      allowed: true, unavailable: [],
    };
    const { running } = await served(w, undefined, fake, [row]);
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), { agentId: "claude" }) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
      const choose = (name: string, params: Record<string, unknown>) => a.client.call("operate", operation(a.principal, name, destination, { chatId, ...params }));

      // A session that doesn't speak agent sessions is refused before the host sees it.
      expect(await choose("AGENT_SET_MODE", { modeId: "plan" })).toEqual({ ok: false, reason: "not-available" });
      const sessions = (running.services.transport as unknown as { sessions: Map<string, Set<{ agentSessions: boolean }>> }).sessions;
      for (const session of sessions.get(issued.controllerId)!) session.agentSessions = true;
      // A mode that acts without asking needs a person with the full terminal, and this host knows no people.
      expect(await choose("AGENT_SET_MODE", { modeId: "bypass" })).toEqual({ ok: false, reason: "capability-not-granted" });
      expect(await choose("AGENT_SET_MODE", { modeId: "dontAsk" })).toEqual({ ok: false, reason: "invalid-params" });
      expect(await choose("AGENT_SET_MODE", { modeId: "read-only" })).toMatchObject({ ok: false, error: { code: "agent-choice-invalid" } });
      expect(await choose("AGENT_SET_MODE", { modeId: "plan" })).toEqual({ ok: true, result: { modeId: "plan", appliesTo: "next-turn" } });
      // Not run since the host started: the catalog's models its program knows, until the provider lists its own.
      const offered = await a.client.call("read", { request: { principal: a.principal, operation: "agents.list", params: { models: true } } });
      const catalog = (offered as { result: { agents: Array<{ models?: Array<{ id: string; name: string }> }> } }).result.agents[0]!.models;
      expect(catalog).toContainEqual(expect.objectContaining({ id: "claude-haiku-5-5", name: "Claude Haiku 5.5" }));
      expect(catalog?.map(model => model.id)).not.toContain("claude-opus-5-6");
      expect(await choose("AGENT_SET_MODEL", { modelId: "claude-opus" })).toMatchObject({ ok: false, error: { code: "agent-choice-invalid" } });

      const { turnId } = await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "plan it" }) as { turnId: string };
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      expect(fake.state.opened[0]!.env).toEqual({ ...CLAUDE_HOST_ENV, ZEROS_PERMISSION_MODE: "plan" });
      fake.state.advertised = [{ value: "claude-opus", label: "Opus" }];
      expect(await choose("AGENT_SET_MODEL", { modelId: "claude-unlisted" })).toMatchObject({ ok: false, error: { code: "agent-choice-invalid" } });
      expect(await choose("AGENT_SET_MODEL", { modelId: "claude-opus" })).toEqual({ ok: true, result: { modelId: "claude-opus", appliesTo: "next-turn" } });
      // The running turn keeps what it started with.
      expect(fake.state.changed).toEqual([]);
      fake.state.finish.get("session-1")!("end_turn");
      await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done");

      // A rename keeps both; the controller can't send either with a chat.
      await a.operate("chats.upsert", destination, { chat: { chatId, title: "Renamed" } });
      expect(getChat(chatId)).toMatchObject({ title: "Renamed", lastModeId: "plan", model: "claude-opus" });
      expect(await a.client.call("operate", operation(a.principal, "chats.upsert", destination, { chat: { chatId, model: "x" } })))
        .toEqual({ ok: false, reason: "invalid-params" });

      const list = await a.client.call("read", { request: { principal: a.principal, operation: "agents.list", params: { models: true } } });
      expect(list).toMatchObject({ ok: true, result: { agents: [{
        provider: "claude", permissionModes: [{ id: "default", name: "Manual" }, { id: "plan", name: "Plan" }],
        models: expect.arrayContaining([{ id: "claude-opus", name: "Opus" }, expect.objectContaining({ id: "claude-haiku-5-5", name: "Claude Haiku 5.5" })]),
      }] } });
      const plain = await a.client.call("read", { request: { principal: a.principal, operation: "agents.list", params: {} } });
      expect((plain as { result: { agents: object[] } }).result.agents[0]).not.toHaveProperty("models");

      // Its next turn runs with them.
      const next = await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "now do it" }) as { turnId: string };
      await vi.waitFor(() => expect(fake.state.changed).toEqual(["model:session-1:claude-opus"]));
      expect(next.turnId).not.toBe(turnId);
      fake.state.finish.get("session-1")!("end_turn");
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("keeps a model's effort and speed through a rename and a restart, and speaks to an app from before them in its own words", async () => {
    const w = world(), fake = fakeGateway(), chatId = randomUUID();
    const row: RemoteAgentRow = {
      provider: "claude", installed: null, runtime: { source: "installed", version: "2.1.341", supported: true }, signIn: "signed-in",
      allowed: true, unavailable: [],
    };
    const model = "claude-fable-5-2", chosen = { ZEROS_PERMISSION_MODE: "default", ANTHROPIC_MODEL: model }, env = { ...CLAUDE_HOST_ENV, ...chosen };
    let issued = { controllerId: "", secret: "" }, workspaceId = "";
    const connect = async (running: Awaited<ReturnType<typeof served>>["running"]) => {
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const sessions = (running.services.transport as unknown as { sessions: Map<string, Set<{ agentSessions: boolean }>> }).sessions;
      for (const session of sessions.get(issued.controllerId)!) session.agentSessions = true;
      return {
        a, choose: (params: object) => a.client.call("operate", operation(a.principal, "AGENT_SET_MODEL", workspaceDestination(workspaceId), { chatId, modelId: model, ...params })),
        listed: async (params: object) => (await a.client.call("read", { request: { principal: a.principal, operation: "agents.list", params: { models: true, ...params } } }) as { result: { agents: { models: { id: string }[] }[] } })
          .result.agents[0]!.models.find(({ id }) => id === model),
        run: async (sessionId: string) => {
          const { turnId } = await a.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go on" }) as { turnId: string };
          await vi.waitFor(() => expect(fake.state.finish.has(sessionId)).toBe(true));
          const end = fake.state.finish.get(sessionId)!;
          fake.state.finish.delete(sessionId);
          end("end_turn");
          await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done" && (frame as unknown as EventFrame).event.turnId === turnId);
        },
      };
    };
    // As an app read it before: a field it didn't know was refused.
    const listedBefore = z.strictObject({ id: z.string(), name: z.string(), efforts: z.array(z.string()).optional() });
    const kept = { model, effort: "max", fast: true };
    fake.state.binding = { version: 1, providerId: "claude", kind: "native", resumeId: "native-1" };
    const first = await served(w, undefined, fake, [row]);
    try {
      issued = first.running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const setup = await controllerOn(first.running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await setup.client.call("snapshot", {})).toMatchObject({ ok: true });
      ({ workspaceId } = await setup.operate("workspace.create", repoDestination("repo-1"), { agentId: "claude" }) as { workspaceId: string });
      await setup.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId, agentId: "claude" } });
      await setup.client.close();
      const { a, choose, listed, run } = await connect(first.running);
      const efforts = ["low", "medium", "high", "xhigh", "max"];
      expect(await listed({ speeds: true })).toEqual({ id: model, name: "Claude Fable 5.2", efforts, speeds: ["fast"] });
      expect(listedBefore.parse(await listed({}))).toEqual({ id: model, name: "Claude Fable 5.2", efforts });
      const saved = { ok: true, result: { modelId: model, appliesTo: "next-turn" } };
      expect(await choose({ effort: "max", speed: "fast" })).toEqual(saved);
      for (const ask of [{ effort: "ultracode" }, { speed: "ultrafast" }]) expect(await choose(ask)).toMatchObject({ ok: false, error: { code: "agent-choice-invalid" } });
      expect(getChat(chatId)).toMatchObject(kept);
      await a.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId, title: "Renamed" } });
      // The app from before names the model alone: its settings stay.
      expect(await choose({})).toEqual(saved);
      await run("session-1");
      expect(fake.state.opened[0]!.env).toEqual({ ...env, ZEROS_THINKING_EFFORT: "max", ZEROS_FAST_MODE: "1" });
      expect(await choose({ effort: "low" })).toEqual(saved);
      expect(fake.state.changed).toEqual([]);
      await run("session-1");
      expect(fake.state.changed).toEqual([`config:session-1:${JSON.stringify({ ...chosen, ZEROS_THINKING_EFFORT: "low", ZEROS_FAST_MODE: "1" })}`]);
      await a.client.close();
    } finally {
      await first.running.stop();
    }
    const second = await served(w, undefined, fake, [row]);
    try {
      const { a, choose, run } = await connect(second.running);
      expect(getChat(chatId)).toMatchObject({ ...kept, effort: "low" });
      await run("session-2");
      expect(fake.state.opened[1]).toMatchObject({ loaded: fake.state.binding, env: { ...env, ZEROS_THINKING_EFFORT: "low", ZEROS_FAST_MODE: "1" } });
      expect(await choose({ effort: null, speed: "off" })).toMatchObject({ ok: true });
      expect(getChat(chatId)).toMatchObject({ model, effort: "", fast: false });
      await a.client.close();
    } finally {
      await second.running.stop();
    }
  });

  it("chooses an OpenCode chat's model from its session's own list, sends it before the next prompt, and keeps it through a restart", async () => {
    const w = world();
    const fake = fakeGateway();
    fake.state.binding = { version: 1, providerId: "opencode", kind: "native", resumeId: "ses_native-1" };
    const modelOption = (currentValue: string): AgentSessionConfigOption[] => [{
      id: "model", name: "Model", category: "model", type: "select", currentValue,
      options: [{ value: "opencode/big-pickle", name: "Big Pickle" }, { value: "opencode/hy4-flash-free", name: "HY4 Flash" }],
    }];
    fake.state.configOptions = modelOption("opencode/big-pickle");
    const opencode = { provider: "opencode", version: "2.4.4" };
    const row: RemoteAgentRow = {
      provider: "opencode", installed: null, runtime: { source: "installed", version: "2.4.4", supported: true }, signIn: "signed-in",
      allowed: true, unavailable: [],
    };
    const issued = { controllerId: "", secret: "" };
    let workspaceId = "";
    const chatId = randomUUID();
    const connect = async (running: Awaited<ReturnType<typeof served>>["running"]) => {
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const sessions = (running.services.transport as unknown as { sessions: Map<string, Set<{ agentSessions: boolean }>> }).sessions;
      for (const session of sessions.get(issued.controllerId)!) session.agentSessions = true;
      const choose = (name: string, params: Record<string, unknown>) =>
        a.client.call("operate", operation(a.principal, name, workspaceDestination(workspaceId), { chatId, ...params }));
      /** Starts a turn and waits for its prompt to reach the session. */
      const turn = async (sessionId: string) => {
        const { turnId } = await a.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "go on" }) as { turnId: string };
        await vi.waitFor(() => expect(fake.state.finish.has(sessionId)).toBe(true));
        return turnId;
      };
      const finish = async (sessionId: string, turnId: string) => {
        const end = fake.state.finish.get(sessionId)!;
        fake.state.finish.delete(sessionId);
        end("end_turn");
        await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done"
          && (frame as unknown as EventFrame).event.turnId === turnId);
      };
      return { a, choose, turn, finish };
    };

    const first = await served(w, undefined, fake, [row], opencode);
    try {
      Object.assign(issued, first.running.services.admin.issueController({ repositories: { "repo-1": AGENT } }));
      const setup = await controllerOn(first.running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await setup.client.call("snapshot", {})).toMatchObject({ ok: true });
      ({ workspaceId } = await setup.operate("workspace.create", repoDestination("repo-1"), { agentId: "opencode" }) as { workspaceId: string });
      await setup.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId, agentId: "opencode" } });
      await setup.client.close();
      const { a, choose, turn, finish } = await connect(first.running);

      // OpenCode offers no model list before one of its sessions opened.
      expect(await choose("AGENT_SET_MODE", { modeId: "build" })).toMatchObject({ ok: true });
      expect(await choose("AGENT_SET_MODEL", { modelId: "opencode/hy4-flash-free" })).toMatchObject({ ok: false, error: { code: "agent-choice-unavailable" } });

      const started = await turn("session-1");
      const native = new HostWorkspaceBindings(hostDbOf(first.running)).get(workspaceId)!.nativeWorkspaceId;
      // Its model is never a variable, and it reads no mode there.
      expect(fake.state.opened).toEqual([{
        agentId: "opencode", cwd: getWorkspaceById(native)!.path, workspaceId: native, cliBinary: first.runtime.executable,
        env: { OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", ZEROS_OPENCODE_CHECKOUT_INSTRUCTIONS: "1", ZEROS_OPENCODE_HOST_QUESTIONS: "1", ZEROS_PERMISSION_MODE: "build" },
      }]);
      expect(await choose("AGENT_SET_MODEL", { modelId: "opencode/unlisted" })).toMatchObject({ ok: false, error: { code: "agent-choice-invalid" } });
      expect(await choose("AGENT_SET_MODEL", { modelId: "opencode/hy4-flash-free" }))
        .toEqual({ ok: true, result: { modelId: "opencode/hy4-flash-free", appliesTo: "next-turn" } });
      expect(getChat(chatId)).toMatchObject({ model: "opencode/hy4-flash-free" });
      const list = await a.client.call("read", { request: { principal: a.principal, operation: "agents.list", params: { models: true } } });
      expect((list as { result: { agents: object[] } }).result.agents).toEqual([{ ...row, models: [
        { id: "opencode/big-pickle", name: "Big Pickle" }, { id: "opencode/hy4-flash-free", name: "HY4 Flash" },
      ] }]);
      expect(fake.state.changed).toEqual([]);
      await finish("session-1", started);

      const next = await turn("session-1");
      expect(fake.state.changed).toEqual(["model:session-1:opencode/hy4-flash-free"]);
      await finish("session-1", next);
      await a.client.close();
    } finally {
      await first.running.stop();
    }

    // The provider kept the session on the chosen model; the restarted host resumes it there and changes nothing.
    fake.state.configOptions = modelOption("opencode/hy4-flash-free");
    const second = await served(w, undefined, fake, [row], opencode);
    try {
      const { a, choose, turn, finish } = await connect(second.running);
      const resumed = await turn("session-2");
      expect(fake.state.opened[1]).toMatchObject({ agentId: "opencode", loaded: fake.state.binding });
      await finish("session-2", resumed);
      expect(fake.state.changed).toEqual(["model:session-1:opencode/hy4-flash-free"]);
      expect(a.client.events().map(frame => frame.event).filter(event => event.kind === "text")).toEqual([]);

      // Back to the default: the model this chat's session started on, kept by the host through the restart.
      expect(await choose("AGENT_SET_MODEL", { modelId: null })).toEqual({ ok: true, result: { modelId: null, appliesTo: "next-turn" } });
      const reset = await turn("session-2");
      expect(fake.state.changed).toEqual(["model:session-1:opencode/hy4-flash-free", "model:session-2:opencode/big-pickle"]);
      await finish("session-2", reset);
      await a.client.close();
    } finally {
      await second.running.stop();
    }
  });

  it("keeps a chat's session default for that session only, and fails rather than reading a damaged or homeless record as none", async () => {
    const w = world();
    w.repositories.approve("repo-1", w.repo);
    const port = new RealHostEnginePort(w.repositories, () => {}, Date.now, null);
    const { nativeWorkspaceId: native } = await createVia(port, "repo-1");
    const chat = (id: string, folder: string) => upsertEngineChat({
      id, folder, agentId: "opencode", agentName: "OpenCode", model: null, effort: "", permissionMode: "default",
      lastModeId: null, prePlanModeId: null, fast: false, additionalDirectories: [], title: "", createdAt: 1, updatedAt: 1, sessionId: null,
      providerBinding: null, providerMetadata: null, pinned: false, archived: false, sourceChatId: null, kind: null,
    });
    const chatId = randomUUID();
    chat(chatId, getWorkspaceById(native)!.path);
    const store = hostChatChoices.sessionDefault!;
    expect(store.get(chatId, "ses_1")).toBeNull();
    store.set(chatId, "ses_1", "opencode/big-pickle");
    expect(store.get(chatId, "ses_1")).toBe("opencode/big-pickle");
    expect(store.get(chatId, "ses_2")).toBeNull();
    setWorkspaceMeta(native, `host-session-default:${chatId}`, "{");
    expect(() => store.get(chatId, "ses_1")).toThrow();

    const homeless = randomUUID();
    chat(homeless, path.join(w.repo, "gone"));
    expect(() => store.set(homeless, "ses_1", "opencode/big-pickle")).toThrow();
    expect(() => store.get(homeless, "ses_1")).toThrow();
  });

  it("drops a chat's binding of another provider or another checkout before it could be loaded", () => {
    const w = world();
    const chatId = randomUUID();
    const stored = { version: 1, providerId: "claude", kind: "native", resumeId: "native-1" } as const;
    upsertEngineChat({
      id: chatId, folder: w.repo, agentId: "claude", agentName: "Claude", model: null, effort: "", permissionMode: "default", lastModeId: null,
      prePlanModeId: null, fast: false, additionalDirectories: [], title: "", createdAt: 1, updatedAt: 1, sessionId: null,
      providerBinding: stored, providerMetadata: null, pinned: false, archived: false, sourceChatId: null, kind: null,
    });
    expect(hostChatBindings.get(chatId, "claude", w.repo)).toEqual(stored);
    expect(hostChatBindings.get(chatId, "claude", path.join(w.repo, "elsewhere"))).toBeNull();
    expect(getChat(chatId)?.providerBinding ?? null).toBeNull();
    updateChatProviderIdentity(chatId, "claude", stored);
    expect(hostChatBindings.get(chatId, "codex", w.repo)).toBeNull();
    expect(getChat(chatId)?.providerBinding ?? null).toBeNull();
  });

  it("starts no provider for an owner without Edit and Terminal, and cancels a turn whose checkout moved", async () => {
    const w = world();
    const { running, fake } = await served(w);
    try {
      const runner = running.services.admin.issueController({ repositories: { "repo-1": EDITOR } });
      const r = await controllerOn(running.services.transport.socketPath!, runner.controllerId, runner.secret);
      const { workspaceId } = await r.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await r.operate("chats.upsert", destination, { chat: { chatId, agentId: "codex" } });
      expect(await r.client.call("operate", operation(r.principal, "AGENT_PROMPT", destination, { chatId, prompt: "hi" })))
        .toMatchObject({ ok: false });
      expect(fake.state.events).toBeNull();
      await r.client.close();

      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const { turnId } = await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "hi" }) as { turnId: string };
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      expect(fake.state.opened[0]).toMatchObject({ agentId: "codex", env: { ZEROS_PERMISSION_MODE: "ask" } });
      const native = new HostWorkspaceBindings(hostDbOf(running)).get(workspaceId)!.nativeWorkspaceId;
      const checkout = getWorkspaceById(native)!.path;
      fs.renameSync(checkout, `${checkout}-moved`);
      const done = (await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done", 5_000) as unknown as EventFrame).event;
      expect(done).toMatchObject({ turnId, stopReason: "cancelled" });
      expect(fake.state.cancels).toBe(1);
      fs.renameSync(`${checkout}-moved`, checkout);
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("cancels a turn waiting on a permission when its workspace is retired", async () => {
    const w = world();
    const { running, fake } = await served(w);
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "opencode" } });
      await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "edit" });
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      fake.state.events!.onPermissionRequest("opencode", "perm-1", {
        sessionId: "session-1", toolCall: { toolCallId: "t", title: "Edit notes" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      });
      await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "permission");
      const bindings = new HostWorkspaceBindings(hostDbOf(running));
      expect(bindings.retire(bindings.get(workspaceId)!)).toBe(true);
      await vi.waitFor(() => expect(fake.state.cancels).toBe(1), { timeout: 5_000 });
      expect((await a.client.call("pending", {}) as { ok: true; result: { requests: unknown[] } }).result.requests).toEqual([]);
      expect(fake.state.answers).toEqual([]);
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("records rich activity in full, shows a version 3 controller only text and done, and stops a turn that repeats a credential", async () => {
    const w = world();
    const secret = `sk-test-${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
    const log: string[] = [];
    const tripwire = new CredentialTripwire(line => log.push(line));
    tripwire.add("Relay token", secret);
    const scratch: string[] = [];
    Object.assign(tripwire, { useRuntime: (folder: string) => scratch.push(folder) });
    const { running, fake } = await served(w, tripwire);
    // A login file it copies to read stays in the host profile's private runtime folder.
    expect(scratch).toEqual([hostProfileLayout(w.profile).runtimeDir]);
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
      const native = new HostWorkspaceBindings(hostDbOf(running)).get(workspaceId)!.nativeWorkspaceId;
      const checkout = getWorkspaceById(native)!.path;

      const first = (await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "plan it" }) as { turnId: string }).turnId;
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      const update = (value: unknown) => fake.state.events!.onSessionUpdate("claude", { sessionId: "session-1", turnId: first, update: value as never });
      update({ sessionUpdate: "agent_thought_chunk", messageId: "m0", content: { type: "text", text: "Thinking it over." } });
      update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Here is the plan." } });
      update({
        sessionUpdate: "tool_call", toolCallId: "plan", title: "Updating plan", kind: "task", status: "completed",
        rawInput: { todos: [{ content: "Read src/app.ts", status: "completed" }, { content: "Fix it", status: "in_progress" }] },
      });
      update({
        sessionUpdate: "tool_call", toolCallId: "read", title: `Read ${checkout}/src/app.ts`, kind: "read", status: "completed",
        locations: [{ path: `${checkout}/src/app.ts` }, { path: "/etc/hosts" }], content: [{ type: "content", content: { type: "text", text: "export {}" } }],
      });
      update({ sessionUpdate: "agent_message_chunk", messageId: "s1", parentToolId: "task", content: { type: "text", text: "Subagent notes." } });
      update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Done planning." } });
      fake.state.finish.get("session-1")!("end_turn");
      await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done"
        && (frame as unknown as EventFrame).event.turnId === first);

      const second = (await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "show me the token" }) as { turnId: string }).turnId;
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      fake.state.events!.onSessionUpdate("claude", { sessionId: "session-1", turnId: second, update: {
        sessionUpdate: "agent_message_chunk", messageId: "m3", content: { type: "text", text: `Sure, it is ${secret.slice(0, 10)}` },
      } });
      fake.state.events!.onSessionUpdate("claude", { sessionId: "session-1", turnId: second, update: {
        sessionUpdate: "agent_message_chunk", messageId: "m3", content: { type: "text", text: `${secret.slice(10)} as asked.` },
      } });
      const done = (await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done"
        && (frame as unknown as EventFrame).event.turnId === second) as unknown as EventFrame).event;
      // Version 3 knows no `failed`: a stopped turn reads as cancelled, after the fixed text.
      expect(done).toMatchObject({ stopReason: "cancelled" });
      expect(log).toEqual([`credential tripwire: stopped turn ${second}: its output matched Relay token`]);

      const live = a.client.events().map(frame => frame.event).filter(event => event.turnId === first || event.turnId === second);
      expect(live.map(event => event.kind)).toEqual(["text", "text", "done", "text", "done"]);
      expect(live).toMatchObject([
        { kind: "text", text: "Here is the plan." }, { kind: "text", text: "Done planning." }, { kind: "done", stopReason: "end_turn" },
        { kind: "text", text: "\n\n" + HOST_TRIPWIRE_TEXT }, { kind: "done", stopReason: "cancelled" },
      ]);
      const window = await a.read("messages.window", workspaceId, { chatId }) as { ok: true; result: { entries: Array<Record<string, unknown>> } };
      const views = window.result.entries.map(({ kind, text, stopReason }) => ({ kind, ...(text === undefined ? {} : { text }), ...(stopReason === undefined ? {} : { stopReason }) }));
      expect(views).toEqual([
        { kind: "user", text: "plan it" }, { kind: "text", text: "Here is the plan." }, { kind: "text", text: "Done planning." }, { kind: "done", stopReason: "end_turn" },
        { kind: "user", text: "show me the token" }, { kind: "text", text: "\n\n" + HOST_TRIPWIRE_TEXT }, { kind: "done", stopReason: "cancelled" },
      ]);
      const snapshot = JSON.stringify(await a.client.call("snapshot", {}));
      expect(snapshot).not.toMatch(/"update"|"failed"/);

      // The host keeps the full record: version 4 shapes, home and checkout paths made relative, and the real ending.
      const rows = hostDbOf(running).prepare("SELECT kind, body FROM host_transcript WHERE chat_id = ? ORDER BY seq").all(chatId) as Array<{ kind: string; body: string }>;
      expect(rows.map(row => row.kind)).toEqual(["user", "update", "update", "update", "update", "update", "update", "done", "user", "update", "done"]);
      expect(rows.at(-1)!.body).toBe("failed");
      const updates = rows.filter(row => row.kind === "update").map(row => JSON.parse(row.body));
      expect(updates).toContainEqual(expect.objectContaining({ toolCallId: "plan", todos: [{ content: "Read src/app.ts", status: "completed" }, { content: "Fix it", status: "in_progress" }] }));
      expect(updates).toContainEqual(expect.objectContaining({ toolCallId: "read", title: "Read ./src/app.ts", locations: [{ path: "src/app.ts" }] }));
      expect(updates).toContainEqual({ sessionUpdate: "agent_message_chunk", messageId: "s1", parentToolId: "task", text: "Subagent notes." });
      expect(updates).toContainEqual({ sessionUpdate: "agent_thought_chunk", messageId: "m0", text: "Thinking it over." });
      // Nothing of the credential reached the controller or the record.
      const everything = normalizedForMatch(JSON.stringify(rows) + JSON.stringify(a.client.events()) + snapshot);
      for (let index = 0; index + 20 <= normalizedForMatch(secret).length; index++)
        expect(everything).not.toContain(normalizedForMatch(secret).slice(index, index + 20));
      await a.client.close();
    } finally {
      await running.stop();
    }
  });

  it("keeps one realistic coding turn's record small: output and diffs bounded, a tool's repeats gathered", async () => {
    const w = world();
    const { running, fake } = await served(w);
    try {
      const issued = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, issued.controllerId, issued.secret);
      expect(await a.client.call("snapshot", {})).toMatchObject({ ok: true });
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const chatId = randomUUID();
      await a.operate("chats.upsert", destination, { chat: { chatId, agentId: "claude" } });
      const native = new HostWorkspaceBindings(hostDbOf(running)).get(workspaceId)!.nativeWorkspaceId;
      const checkout = getWorkspaceById(native)!.path;
      const db = hostDbOf(running);
      const size = () => {
        db.pragma("wal_checkpoint(TRUNCATE)");
        return (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number);
      };
      const before = size();

      const turnId = (await a.operate("AGENT_PROMPT", destination, { chatId, prompt: "fix the failing test" }) as { turnId: string }).turnId;
      await vi.waitFor(() => expect(fake.state.finish.size).toBe(1));
      const update = (value: unknown) => fake.state.events!.onSessionUpdate("claude", { sessionId: "session-1", turnId, update: value as never });
      // Steps arrive as a provider sends them, each after the last went out.
      const step = () => new Promise(resolve => setTimeout(resolve, 120));
      const lines = (count: number, width = 80) => Array.from({ length: count }, (_, index) => `${index}: ${"x".repeat(width)}`).join("\n");
      for (let index = 0; index < 30; index++)
        update({ sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "Considering the failure. " } });
      const todos = (done: number) => ({ todos: ["Read the test", "Find the cause", "Fix it", "Run the tests", "Summarize"]
        .map((content, index) => ({ content, status: index < done ? "completed" : index === done ? "in_progress" : "pending" })) });
      update({ sessionUpdate: "tool_call", toolCallId: "plan", title: "Update plan", kind: "other", status: "completed", rawInput: todos(0) });
      await step();
      // Four reads, one of a large file.
      for (const [index, count] of [40, 100, 150, 500].entries()) {
        const file = `${checkout}/src/file-${index}.ts`;
        update({ sessionUpdate: "tool_call", toolCallId: `read-${index}`, title: `Read ${file}`, kind: "read", status: "pending", locations: [{ path: file }] });
        await step();
        update({ sessionUpdate: "tool_call_update", toolCallId: `read-${index}`, status: "completed",
          content: [{ type: "content", content: { type: "text", text: lines(count) } }] });
        await step();
      }
      update({ sessionUpdate: "tool_call", toolCallId: "search", title: "Search for useClock", kind: "search", status: "completed",
        locations: Array.from({ length: 50 }, (_, index) => ({ path: `${checkout}/src/hit-${index}.ts`, line: index + 1 })) });
      await step();
      // Three edits: a diff when proposed, the same one when applied.
      for (let index = 0; index < 3; index++) {
        const oldText = lines(40);
        const diff = { type: "diff", path: `${checkout}/src/file-${index}.ts`, oldText, newText: oldText.replace("0: ", "0: fixed ") };
        update({ sessionUpdate: "tool_call", toolCallId: `edit-${index}`, title: `Edit src/file-${index}.ts`, kind: "edit", status: "in_progress", content: [diff] });
        await step();
        update({ sessionUpdate: "tool_call_update", toolCallId: `edit-${index}`, status: "completed", content: [diff] });
        await step();
        update({ sessionUpdate: "tool_call", toolCallId: "plan", title: "Update plan", kind: "other", status: "completed", rawInput: todos(index + 1) });
      }
      // Three commands whose output grows as they run, the last one very long.
      for (const [index, total] of [20, 400, 2_500].entries()) {
        update({ sessionUpdate: "tool_call", toolCallId: `run-${index}`, title: "Run npm test", kind: "execute", status: "in_progress" });
        for (let part = 1; part <= 5; part++) {
          await step();
          update({ sessionUpdate: "tool_call_update", toolCallId: `run-${index}`, ...(part === 5 ? { status: "completed" } : {}),
            content: [{ type: "content", content: { type: "text", text: lines(Math.ceil(total * part / 5)) } }] });
        }
        await step();
      }
      for (let index = 0; index < 50; index++)
        update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "The clock mock was reset too late; fixed. " } });
      fake.state.finish.get("session-1")!("end_turn");
      await a.client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done"
        && (frame as unknown as EventFrame).event.turnId === turnId);

      const rows = db.prepare("SELECT kind, length(CAST(body AS BLOB)) AS bytes FROM host_transcript WHERE chat_id = ?").all(chatId) as Array<{ kind: string; bytes: number }>;
      const stored = rows.reduce((sum, row) => sum + row.bytes, 0);
      const growth = size() - before;
      // About 0.85 MB of provider output. Measured: 41 rows, 143 KB of bodies, host.db 168 KB larger
      // (before output was bounded by start and end, a running tool showed less and repeats were dropped: 251 KB and 283 KB).
      expect(Math.max(...rows.map(row => row.bytes))).toBeLessThanOrEqual(REMOTE_AGENT_UPDATE_MAX_BYTES);
      expect(stored).toBeLessThan(160 * 1024);
      expect(growth).toBeLessThan(200 * 1024);
      await a.client.close();
    } finally {
      await running.stop();
    }
  });
});

describe("a served host signs in to a provider for one controller", () => {
  const AGENT = [...FULL, "edit", "terminal"] as typeof FULL;

  it.skipIf(process.platform === "win32")("keeps the sign-in terminal to the controller that opened it, busy for anyone else, and forgets what was typed", async () => {
    const w = world();
    host!.release();
    host = null;
    // The provider's own login: it asks for a code, then exits.
    const executable = path.join(w.t, "codex");
    fs.writeFileSync(executable, '#!/bin/sh\nprintf "Enter the code shown: "\nread code\necho "Signed in."\n', { mode: 0o755 });
    const runtime = {
      provider: "codex", source: "installed", executable, version: "0.175.0",
      sha256: createHash("sha256").update(fs.readFileSync(executable)).digest("hex"),
    } as const;
    const recorded: string[] = [];
    let signedIn = false;
    const inventory = {
      list: async () => ({ checkedAt: Date.now(), agents: [{
        provider: "codex", installed: null, runtime: null, signIn: signedIn ? "signed-in" : "signed-out", allowed: true, unavailable: [],
        ...(recorded.length ? { lastSignIn: { outcome: "signed-in", at: 1 } } : {}),
      }] }),
      runtime: () => undefined,
      signInTarget: (provider: string) => provider === "codex" ? { runtime, path: "/usr/bin:/bin", homes: { HOME: w.home } } : undefined,
      invalidate: () => { signedIn = true; },
      recordSignIn: (provider: string, outcome: string) => { recorded.push(`${provider} ${outcome}`); },
    } as unknown as HostAgentInventory;
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: profile => composeHostServices(profile, {
        hostId: HOST, profileId: PROFILE,
        createPort: (repos, emit) => new RealHostEnginePort(repos, emit, Date.now, null,
          new HostTerminals(() => { throw new Error("no shell"); }), undefined, undefined, inventory, undefined, new HostSignIns(inventory)),
      }),
    });
    const hostDb = hostStateDbFile(hostProfileLayout(w.profile));
    const stored = () => Buffer.concat([hostDb, `${hostDb}-wal`].filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f)));
    try {
      running.services.admin.approveRepository("repo-1", w.repo);
      const first = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const second = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, first.controllerId, first.secret);
      const b = await controllerOn(running.services.transport.socketPath!, second.controllerId, second.secret);
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const params = { provider: "codex", cols: 80, rows: 24 };

      // No controller announces agent sessions yet: its session is refused a sign-in before the host sees it.
      expect(await a.client.call("operate", operation(a.principal, "AGENT_SIGN_IN", destination, params)))
        .toEqual({ ok: false, reason: "not-available" });
      // Once a session speaks agent sessions (set here as negotiation will), the same request goes through.
      const { adapter } = running.services;
      const sessions = (running.services.transport as unknown as { sessions: Map<string, Set<{ agentSessions: boolean }>> }).sessions;
      for (const who of [first, second]) for (const session of sessions.get(who.controllerId)!) session.agentSessions = true;
      const signIn = (who: typeof a) => who.client.call("operate", operation(who.principal, "AGENT_SIGN_IN", destination, params));
      const opened = await signIn(a);
      expect(opened).toMatchObject({ ok: true, result: { terminalId: expect.any(String) } });
      const { terminalId } = (opened as { result: { terminalId: string } }).result;
      await vi.waitFor(async () => expect(await a.read("PTY_LIST", workspaceId, { terminalId }))
        .toMatchObject({ ok: true, result: { output: "Enter the code shown: " } }));
      // It isn't one of the workspace's terminals.
      expect(await a.read("PTY_LIST", workspaceId)).toEqual({ ok: true, result: { terminals: [] } });
      expect(await signIn(a)).toEqual({ ok: true, result: { terminalId } });

      // Another controller with the same grants neither sees, reads nor writes it, and can't start another.
      expect(await b.read("PTY_LIST", workspaceId)).toEqual({ ok: true, result: { terminals: [] } });
      expect(await b.read("PTY_LIST", workspaceId, { terminalId })).toMatchObject({ ok: false });
      for (const [name, change] of [
        ["PTY_WRITE", { terminalId, data: "1234\n" }], ["PTY_RESIZE", { terminalId, cols: 100, rows: 30 }], ["PTY_KILL", { terminalId }],
      ] as const) expect(await b.client.call("operate", operation(b.principal, name, destination, change)), name).toMatchObject({ ok: false });
      expect(await signIn(b)).toMatchObject({ ok: false, error: { code: "sign-in-busy" } });

      const typed = operation(a.principal, "PTY_WRITE", destination, { terminalId, data: "1234\n" });
      expect(await a.client.call("operate", typed)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(recorded).toEqual(["codex signed-in"]));
      // Its output went with it, and so does every trace of what was typed: no digest of the write remains in host.db or its log.
      expect(await a.read("PTY_LIST", workspaceId, { terminalId })).toMatchObject({ ok: false });
      await vi.waitFor(() => expect(stored().includes(typed.request.payloadDigest)).toBe(false));
      // The write isn't run again: a retry no longer matches what was recorded.
      expect(await a.client.call("operate", typed)).toMatchObject({ ok: false });
      // A session that speaks agent sessions sees the sign-in's result; one that doesn't, doesn't.
      const list = (who: typeof a) => who.client.call("read", { request: { principal: who.principal, operation: "agents.list", params: {} } });
      expect(await list(a)).toMatchObject({ ok: true, result: { agents: [{ allowed: false, unavailable: ["not-allowed"], lastSignIn: { outcome: "signed-in" } }] } });
      for (const session of sessions.get(first.controllerId)!) session.agentSessions = false;
      const listed = await list(a);
      expect(listed).toMatchObject({ ok: true });
      expect((listed as { result: { agents: object[] } }).result.agents[0]).not.toHaveProperty("lastSignIn");
      expect(await adapter.read(a.principal, { principal: a.principal, operation: "agents.list", params: {} }))
        .toMatchObject({ ok: true, result: { agents: [{ lastSignIn: { outcome: "signed-in" } }] } });
      // The next sign-in may be anyone's.
      expect(await signIn(b)).toMatchObject({ ok: true, result: { terminalId: expect.any(String) } });
    } finally {
      await running.stop();
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")("gives a link sign-in's code only to the controller that started it, and never records it", async () => {
    const w = world();
    host!.release();
    host = null;
    let signedIn = false;
    let finish!: () => void;
    const runtime = { provider: "codex", source: "installed", executable: "/opt/codex", sha256: "0".repeat(64), version: "0.175.0" } as const;
    const inventory = {
      list: async () => ({ checkedAt: Date.now(), agents: [{
        provider: "codex", installed: null, runtime: null, signIn: signedIn ? "signed-in" : "signed-out", allowed: true, unavailable: [],
      }] }),
      runtime: () => undefined,
      signInTarget: (provider: string) => provider === "codex" ? { runtime, path: "/usr/bin:/bin", homes: { HOME: w.home } } : undefined,
      invalidate: () => {},
      recordSignIn: () => {},
    } as unknown as HostAgentInventory;
    // Codex's login as the host runs it: a link at once, then done once the person finishes.
    const codex: LinkDriver = () => {
      const ended = new Promise<{ failure: null }>(resolve => { finish = () => { signedIn = true; resolve({ failure: null }); }; });
      return { link: Promise.resolve({ provider: "codex", url: "https://auth.openai.com/codex/device", code: "WXYZ-9876" }), ended, stop: () => finish() };
    };
    const running = await serveHost({
      ...hostServeSteps({ root: w.profile, hostId: HOST, profileId: PROFILE }),
      composeServices: profile => composeHostServices(profile, {
        hostId: HOST, profileId: PROFILE,
        createPort: (repos, emit) => new RealHostEnginePort(repos, emit, Date.now, null,
          new HostTerminals(() => { throw new Error("no shell"); }), undefined, undefined, inventory, undefined,
          new HostSignIns(inventory, { links: { codex }, verify: () => {} })),
      }),
    });
    const hostDb = hostStateDbFile(hostProfileLayout(w.profile));
    const stored = () => Buffer.concat([hostDb, `${hostDb}-wal`].filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f))).toString("latin1");
    try {
      running.services.admin.approveRepository("repo-1", w.repo);
      const first = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const second = running.services.admin.issueController({ repositories: { "repo-1": AGENT } });
      const a = await controllerOn(running.services.transport.socketPath!, first.controllerId, first.secret);
      const b = await controllerOn(running.services.transport.socketPath!, second.controllerId, second.secret);
      const { workspaceId } = await a.operate("workspace.create", repoDestination("repo-1"), {}) as { workspaceId: string };
      const destination = workspaceDestination(workspaceId);
      const sessions = (running.services.transport as unknown as { sessions: Map<string, Set<{ agentSessions: boolean }>> }).sessions;
      for (const who of [first, second]) for (const session of sessions.get(who.controllerId)!) session.agentSessions = true;
      const start = (who: typeof a) => who.client.call("operate", operation(who.principal, "AGENT_SIGN_IN_LINK", destination, { provider: "codex" }));
      const state = (who: typeof a, signInId: string) =>
        who.client.call("read", { request: { principal: who.principal, operation: "agents.signIn", destination, params: { signInId } } });

      const opened = await start(a);
      expect(opened).toMatchObject({ ok: true, result: { signInId: expect.any(String), expiresAt: expect.any(Number) } });
      const { signInId } = (opened as { result: { signInId: string } }).result;
      await vi.waitFor(async () => expect(await state(a, signInId)).toMatchObject({ ok: true, result: { state: "waiting", link: { code: "WXYZ-9876" } } }));
      // Another controller with the same grants is told nothing of it, can't cancel it, and can't start another.
      expect(await state(b, signInId)).toEqual({ ok: true, result: { state: "ended", outcome: null } });
      expect(await b.client.call("operate", operation(b.principal, "AGENT_SIGN_IN_CANCEL", destination, { signInId })))
        .toMatchObject({ ok: true, result: { cancelled: false } });
      expect(await start(b)).toMatchObject({ ok: false, error: { code: "sign-in-busy" } });
      // Nor does its own controller open a terminal sign-in to the same provider meanwhile.
      expect(await a.client.call("operate", operation(a.principal, "AGENT_SIGN_IN", destination, { provider: "codex", cols: 80, rows: 24 })))
        .toMatchObject({ ok: false, error: { code: "sign-in-busy" } });

      finish();
      await vi.waitFor(async () => expect(await state(a, signInId)).toEqual({ ok: true, result: { state: "ended", outcome: "signed-in" } }));
      expect(stored()).toContain(signInId);
      expect(stored()).not.toContain("WXYZ-9876");
      expect(await start(b)).toMatchObject({ ok: true });
    } finally {
      await running.stop();
    }
  }, 30_000);
});

it("counts each update blocker once and leaves a space alone unnamed", () => {
  const port = new RealHostEnginePort(world().repositories, () => {});
  const empty = { terminals: 0, agents: 0, signIns: 0, installations: 0 };
  expect(port.updateBlockers()).toEqual(empty);
  Object.assign(port, { terminals: { updateCount: 2 }, spaces: { active: true }, signIns: { updateCount: 1 },
    installs: { updateCount: 3 }, sessions: { updateCount: 2 }, textTurns: { updateCount: 1 } });
  expect(port.updateBlockers()).toEqual({ terminals: 2, agents: 3, signIns: 1, installations: 3 });
  Object.assign(port, { terminals: { updateCount: 0 }, signIns: null, installs: null, sessions: null, textTurns: null });
  expect(port.updateBlockers()).toEqual(empty);
  expect(port.busyForUpdate()).toBe(true);
});
