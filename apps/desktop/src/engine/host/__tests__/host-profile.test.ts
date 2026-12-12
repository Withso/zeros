import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSqlite } from "../../db/sqlite";
import { closeZerosDb, isZerosDbOpen, MigrationBackupRequiredError, openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { latestSchemaVersion, MIGRATIONS } from "../../db/migrations";
import { zerosDataDir, zerosDbPath, zerosDesignWorkspacesRoot, zerosLocalLogDir, zerosStateRoot, zerosWorkspacesRoot } from "../../db/paths";
import { userSettingsDir } from "../../settings/files";
import { applyHostProfile, assertHostProfileIsolated, HostProfileError, hostProfileEnv, hostProfileLayout } from "../profile";
import { acquireHostProfileLock, HostProfileBusyError } from "../profile-lock";
import { openHostProfile } from "../start";

const ENV_NAMES = Object.keys(hostProfileEnv(hostProfileLayout("/x")));
let savedEnv: Record<string, string | undefined>;
const dirs: string[] = [];
beforeEach(() => { savedEnv = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]])); });
afterEach(() => {
  closeZerosDb();
  setZerosDbPathForTesting(null);
  vi.useRealTimers();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function temp(prefix = "zeros-host-profile-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

describe("host profile layout and isolation", () => {
  const home = () => {
    const dir = path.join(temp(), "home");
    fs.mkdirSync(path.join(dir, ".zeros"), { recursive: true });
    return dir;
  };
  const check = (h: string, root: string) => assertHostProfileIsolated(hostProfileLayout(root), { home: h, platform: "darwin", env: {} });

  it("puts every root under the profile and refuses a relative path", () => {
    expect(() => hostProfileLayout("profiles/a")).toThrow(HostProfileError);
    expect(() => hostProfileLayout("")).toThrow(HostProfileError);
    const layout = hostProfileLayout("/hosts/a");
    for (const dir of [layout.dataDir, layout.stateRoot, layout.workspacesRoot, layout.designWorkspacesRoot, layout.logDir, layout.runtimeDir, layout.lockFile])
      expect(dir.startsWith("/hosts/a/")).toBe(true);
  });

  it.each([
    ["the home folder", ""],
    ["a stable state root", ".zeros/host"],
    ["an Alpha state root", ".zeros-alpha"],
    ["a Local instance state root", ".zeros-local/instances/a"],
    ["the visible workspaces root", "zeros/workspaces/host"],
    ["a Local visible root", "zeros-local-abc"],
    ["the app-data profile", "Library/Application Support/com.zeros/host"],
    ["a per-instance app-data sibling", "Library/Application Support/com.zeros.dev-feature"],
    ["the Local family's caches", "Library/Caches/com.zeros.local/bundles"],
    ["the Local family's logs", "Library/Logs/com.zeros.local"],
    ["a folder holding app data", "Library"],
  ])("refuses %s", (_label, relative) => {
    const h = home();
    expect(() => check(h, path.join(h, relative))).toThrow(HostProfileError);
  });

  it("refuses a folder that contains the home folder", () => {
    const h = home();
    expect(() => check(h, path.dirname(h))).toThrow(/contains your home folder/);
  });

  it("follows links into a desktop profile", () => {
    const h = home();
    fs.symlinkSync(path.join(h, ".zeros"), path.join(h, "innocent"));
    expect(() => check(h, path.join(h, "innocent", "host"))).toThrow(HostProfileError);
  });

  it("accepts an isolated folder inside or outside home", () => {
    const h = home();
    expect(() => check(h, path.join(h, "hosts", "a"))).not.toThrow();
    expect(() => check(h, path.join(h, "Library", "Application Support", "my-host"))).not.toThrow();
    expect(() => check(h, path.join(temp(), "profile"))).not.toThrow();
  });

  it("points every engine root at the profile and withholds the desktop secret store", () => {
    const layout = hostProfileLayout(path.join(temp(), "profile"));
    process.env.ZEROS_SECRETS_FILE = "/desktop/secrets";
    process.env.ZEROS_SHARED_SECRETS_DIR = "/desktop";
    applyHostProfile(layout);
    expect(zerosDataDir()).toBe(layout.dataDir);
    expect(zerosDbPath()).toBe(path.join(layout.dataDir, "zeros.db"));
    expect(zerosStateRoot()).toBe(layout.stateRoot);
    expect(userSettingsDir()).toBe(layout.stateRoot);
    expect(zerosWorkspacesRoot()).toBe(layout.workspacesRoot);
    expect(zerosDesignWorkspacesRoot()).toBe(layout.designWorkspacesRoot);
    expect(zerosLocalLogDir()).toBe(layout.logDir);
    expect(process.env.ZEROS_SECRETS_FILE).toBeUndefined();
    expect(process.env.ZEROS_SHARED_SECRETS_DIR).toBeUndefined();
  });
});

describe("opening a host profile", () => {
  /** A real database at schema v1, standing in for an older profile. */
  function olderDatabase(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const old = openSqlite(file);
    old.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
    for (const m of MIGRATIONS.filter(m => m.version <= 1)) {
      old.exec(m.up);
      old.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(m.version, m.name);
    }
    old.close();
  }
  const version = (file: string) => {
    const db = openSqlite(file, { readonly: true });
    try { return (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v; }
    finally { db.close(); }
  };
  /** VACUUM INTO refuses a non-empty target, standing in for a full or read-only disk. */
  function occupyBackupTarget(file: string, applied: number) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T09:00:00.000Z"));
    fs.writeFileSync(`${file}.pre-migration-v${applied}-20261212T090000000Z.bak`, "occupied");
  }

  it("opens a fresh profile, then reopens it at the current schema", () => {
    const root = path.join(temp(), "profile");
    const first = openHostProfile({ root });
    expect(first.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: latestSchemaVersion() });
    expect(fs.existsSync(path.join(root, "data", "zeros.db"))).toBe(true);
    first.release();
    expect(isZerosDbOpen()).toBe(false);
    const second = openHostProfile({ root });
    expect(second.bootId).not.toBe(first.bootId);
    second.release();
  });

  it("migrates an older profile only after a backup", () => {
    const root = path.join(temp(), "profile");
    const file = path.join(root, "data", "zeros.db");
    olderDatabase(file);
    const host = openHostProfile({ root });
    host.release();
    expect(fs.readdirSync(path.dirname(file)).some(name => /\.pre-migration-v1-.*\.bak$/.test(name))).toBe(true);
    expect(version(file)).toBe(latestSchemaVersion());
  });

  it("stops before migrating when the required backup fails, and releases the profile", () => {
    const root = path.join(temp(), "profile");
    const file = path.join(root, "data", "zeros.db");
    olderDatabase(file);
    occupyBackupTarget(file, 1);
    expect(() => openHostProfile({ root })).toThrow(MigrationBackupRequiredError);
    expect(version(file)).toBe(1);
    expect(isZerosDbOpen()).toBe(false);
    expect(process.env.ZEROS_DATA_DIR).toBe(savedEnv.ZEROS_DATA_DIR);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("keeps the desktop's best-effort backup: migrations still run when the copy fails", () => {
    const file = path.join(temp(), "zeros.db");
    olderDatabase(file);
    occupyBackupTarget(file, 1);
    setZerosDbPathForTesting(file);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    openZerosDb();
    closeZerosDb();
    expect(version(file)).toBe(latestSchemaVersion());
  });

  it("never touches a profile another host owns", () => {
    const root = path.join(temp(), "profile");
    const other = acquireHostProfileLock(hostProfileLayout(root));
    try {
      expect(() => openHostProfile({ root })).toThrow(HostProfileBusyError);
      expect(fs.existsSync(path.join(root, "data"))).toBe(false);
      expect(process.env.ZEROS_DATA_DIR).toBe(savedEnv.ZEROS_DATA_DIR);
    } finally {
      other.release();
    }
  });

  it("releases ownership and restores the environment when opening fails after the lock", () => {
    const root = path.join(temp(), "profile");
    const failing = () => { throw new Error("disk gone"); };
    expect(() => openHostProfile({ root }, { openDb: failing })).toThrow("disk gone");
    expect(process.env.ZEROS_STATE_ROOT).toBe(savedEnv.ZEROS_STATE_ROOT);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("refuses a desktop profile before taking any lock", () => {
    const home = path.join(temp(), "home");
    const root = path.join(home, ".zeros", "host");
    expect(() => openHostProfile({ root }, { isolation: { home, platform: "darwin", env: {} } })).toThrow(HostProfileError);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("refuses to share a process whose database is already open", () => {
    const desktop = path.join(temp(), "zeros.db");
    setZerosDbPathForTesting(desktop);
    openZerosDb();
    const root = path.join(temp(), "profile");
    expect(() => openHostProfile({ root })).toThrow(/needs its own process/);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });
});
