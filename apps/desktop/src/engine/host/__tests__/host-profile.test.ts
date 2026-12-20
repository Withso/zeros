import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSqlite } from "../../db/sqlite";
import { closeZerosDb, closeZerosDbStrict, DatabaseCloseUncertainError, isZerosDbOpen, MigrationBackupRequiredError, openZerosDb, setZerosDbPathForTesting, UnsupportedDatabaseSchemaError, zerosDbFile } from "../../db/database";
import { backupBeforeMigrations } from "../../db/migration-backup";
import { latestSchemaVersion, MIGRATIONS } from "../../db/migrations";
import { zerosDataDir, zerosDbPath, zerosDesignWorkspacesRoot, zerosLocalLogDir, zerosStateRoot, zerosWorkspacesRoot } from "../../db/paths";
import { userSettingsDir } from "../../settings/files";
import { applyHostProfile, assertHostProfileIsolated, assertHostProfilePathsSafe, assertNoDesktopOverlap, captureDesktopRoots, HostProfileError, hostLedgerMarkerFile, hostProfileEnv, hostProfileLayout } from "../profile";
import { HostLedgerMismatchError, HostLedgerMissingError } from "../host-db";
import { acquireHostProfileLock, HostProfileBusyError } from "../profile-lock";
import { groupWriteIsPrivate } from "../private-group";
import { openHostProfile } from "../start";
import { onWindows, posixOnly, profileRoot as privateRoot, windowsOnly, windowsTimeout } from "./profile-fixtures";

vi.mock("../private-group", async load => {
  const real = await load<typeof import("../private-group")>();
  return { ...real, groupWriteIsPrivate: vi.fn(real.groupWriteIsPrivate) };
});

const ENV_NAMES = [...Object.keys(hostProfileEnv(hostProfileLayout("/x"))), "ZEROS_STATE_ROOT", "ZEROS_LOG_DIR"];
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

const profileRoot = (root = path.join(temp(), "profile")) => privateRoot(root);

/** A refused open left no trace: no root, or on Windows, where the root exists first, no runtime folder. */
const untouched = (root: string) => !fs.existsSync(onWindows ? path.join(root, "runtime") : root);

function temp(prefix = "zeros-host-profile-") {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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
    const root = path.resolve("hosts", "a");
    const layout = hostProfileLayout(root);
    for (const dir of [layout.dataDir, layout.stateRoot, layout.workspacesRoot, layout.designWorkspacesRoot, layout.logDir, layout.runtimeDir, layout.lockFile])
      expect(dir.startsWith(root + path.sep)).toBe(true);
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

  it("ignores state and log overrides a desktop launch inherits without the host marker", () => {
    delete process.env.ZEROS_HOST_PROFILE;
    const before = { state: zerosStateRoot(), log: zerosLocalLogDir() };
    process.env.ZEROS_STATE_ROOT = "/inherited/state";
    process.env.ZEROS_LOG_DIR = "/inherited/logs";
    expect(zerosStateRoot()).toBe(before.state);
    expect(zerosLocalLogDir()).toBe(before.log);
    process.env.ZEROS_HOST_PROFILE = "/hosts/a";
    expect(zerosStateRoot()).toBe(before.state);
    expect(zerosLocalLogDir()).toBe(before.log);
  });
});

describe("paths inside a host profile", () => {
  /** Another profile's files that a hostile layout tries to reach. */
  function victim() {
    const dir = path.join(temp(), "victim");
    fs.mkdirSync(dir, { recursive: true });
    const db = path.join(dir, "zeros.db");
    fs.writeFileSync(db, "victim database");
    return { dir, db, snapshot: () => fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), "utf8")]) };
  }

  it.each(["data", "runtime", "state", "logs", "workspaces"])("refuses a linked %s folder and leaves its target untouched", name => {
    const root = profileRoot();
    const target = victim();
    const before = target.snapshot();
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.symlinkSync(target.dir, path.join(root, name));
    expect(() => openHostProfile({ root })).toThrow(/is a link/);
    expect(target.snapshot()).toEqual(before);
    expect(isZerosDbOpen()).toBe(false);
    expect(process.env.ZEROS_DATA_DIR).toBe(savedEnv.ZEROS_DATA_DIR);
  });

  it.each([
    ["a linked database", (from: string, to: string) => fs.symlinkSync(from, to), /is a link/],
    ["a hard-linked database", (from: string, to: string) => fs.linkSync(from, to), /another name/],
  ])("refuses %s and leaves the other database untouched", (_label, alias, message) => {
    const root = profileRoot();
    const target = victim();
    fs.mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
    alias(target.db, path.join(root, "data", "zeros.db"));
    expect(() => openHostProfile({ root })).toThrow(message);
    expect(fs.readFileSync(target.db, "utf8")).toBe("victim database");
    expect(fs.existsSync(path.join(root, "runtime", "host.lock"))).toBe(false);
  });

  // Mode bits and uids do not describe a Windows access list; Windows checks the list itself (windows-profile.ts).
  posixOnly.each([["the profile root", ""], ["its data folder", "data"]])("refuses %s when other users can write it", (_label, relative) => {
    const root = profileRoot();
    fs.mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(root, relative), 0o777);
    expect(() => openHostProfile({ root })).toThrow(/writable by other users/);
    expect(fs.existsSync(path.join(root, "runtime"))).toBe(false);
  });

  posixOnly("accepts group write only from the user's private group, and names the fix otherwise", () => {
    const root = profileRoot();
    fs.mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
    fs.chmodSync(root, 0o770);
    vi.mocked(groupWriteIsPrivate).mockReturnValue(false);
    try {
      expect(() => openHostProfile({ root })).toThrow(`The host profile path ${root} is writable by other users. Run chmod 700 ${root}, then try again.`);
      vi.mocked(groupWriteIsPrivate).mockReturnValue(true);
      openHostProfile({ root }).release();
      // Write for everyone is refused whatever the group.
      fs.chmodSync(path.join(root, "data"), 0o772);
      expect(() => openHostProfile({ root })).toThrow(/data is writable by other users\. Run chmod 700 /);
    } finally { vi.mocked(groupWriteIsPrivate).mockReset(); }
  });

  posixOnly("refuses a folder owned by another user", () => {
    const root = profileRoot();
    fs.mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
    expect(() => assertHostProfilePathsSafe(hostProfileLayout(root), { uid: (process.getuid?.() ?? 0) + 1 })).toThrow(/another user/);
  });

  it("names the real path when the profile is checked under another name", () => {
    const real = path.join(temp(), "profile");
    fs.mkdirSync(real, { mode: 0o700 });
    const link = path.join(temp(), "alias");
    fs.symlinkSync(real, link, "junction");
    expect(() => assertHostProfilePathsSafe(hostProfileLayout(link)))
      .toThrow(`The host profile path ${link} must be given by its real path: use ${real}.`);
  });

  posixOnly("follows a link only at the root and owns the real folder", () => {
    const real = path.join(temp(), "profile");
    fs.mkdirSync(real, { mode: 0o700 });
    const link = path.join(temp(), "alias");
    fs.symlinkSync(real, link);
    const host = openHostProfile({ root: link });
    expect(host.layout.root).toBe(real);
    expect(fs.existsSync(path.join(real, "data", "zeros.db"))).toBe(true);
    host.release();
  });

  windowsOnly("refuses a Windows profile reached through a link, and opens it by its real path", () => {
    const real = profileRoot();
    const link = path.join(temp(), "alias");
    fs.symlinkSync(real, link, "junction");
    expect(() => openHostProfile({ root: link })).toThrow(HostProfileError);
    expect(fs.existsSync(path.join(real, "runtime"))).toBe(false);
    openHostProfile({ root: real }).release();
    expect(fs.existsSync(path.join(real, "data", "zeros.db"))).toBe(true);
  });

  windowsOnly("refuses a missing Windows root by name and makes nothing", () => {
    const root = path.join(temp(), "missing");
    expect(() => openHostProfile({ root })).toThrow(HostProfileError);
    expect(() => openHostProfile({ root })).toThrow(`The host profile path ${root} does not exist.`);
    expect(fs.existsSync(root)).toBe(false);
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
    const root = profileRoot();
    const first = openHostProfile({ root });
    expect(first.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: latestSchemaVersion() });
    expect(fs.existsSync(path.join(root, "data", "zeros.db"))).toBe(true);
    first.release();
    expect(isZerosDbOpen()).toBe(false);
    expect(process.env.ZEROS_HOST_PROFILE).toBe(savedEnv.ZEROS_HOST_PROFILE);
    expect(process.env.ZEROS_DATA_DIR).toBe(savedEnv.ZEROS_DATA_DIR);
    expect(zerosDbFile()).not.toBe(path.join(root, "data", "zeros.db"));
    const second = openHostProfile({ root });
    expect(second.bootId).not.toBe(first.bootId);
    second.release();
  });

  it("migrates an older profile only after a backup", () => {
    const root = profileRoot();
    const file = path.join(root, "data", "zeros.db");
    olderDatabase(file);
    const host = openHostProfile({ root });
    host.release();
    expect(fs.readdirSync(path.dirname(file)).some(name => /\.pre-migration-v1-.*\.bak$/.test(name))).toBe(true);
    expect(version(file)).toBe(latestSchemaVersion());
  });

  it("stops before migrating when the required backup fails, and releases the profile", () => {
    const root = profileRoot();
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
    const root = profileRoot();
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
    const root = profileRoot();
    const failing = () => { throw new Error("disk gone"); };
    expect(() => openHostProfile({ root }, { openDb: failing })).toThrow("disk gone");
    expect(process.env.ZEROS_STATE_ROOT).toBe(savedEnv.ZEROS_STATE_ROOT);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("opens the host database beside zeros.db and keeps the desktop schema unchanged", () => {
    const root = profileRoot();
    const host = openHostProfile({ root });
    const table = (db: { prepare(sql: string): { get(...a: unknown[]): unknown } }, name: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    expect(table(host.hostDb, "remote_receipts")).toBeTruthy();
    expect(table(host.hostDb, "remote_workspace_bindings")).toBeTruthy();
    expect(table(host.db, "remote_receipts")).toBeUndefined();
    expect(table(host.db, "remote_workspace_bindings")).toBeUndefined();
    // The desktop migration chain does not move for host state.
    expect(latestSchemaVersion()).toBe(56);
    expect(table(host.db, "session_records")).toBeTruthy();
    expect(table(host.hostDb, "session_records")).toBeUndefined();
    host.release();
    expect(host.hostDb.open).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("closes zeros.db and releases the profile when the host database cannot open", () => {
    const root = profileRoot();
    const file = path.join(root, "data", "host.db");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const existing = openSqlite(file);
    existing.exec("CREATE TABLE remote_receipts (operation_id TEXT PRIMARY KEY)");
    existing.close();
    expect(() => openHostProfile({ root })).toThrow(UnsupportedDatabaseSchemaError);
    expect(isZerosDbOpen()).toBe(false);
    expect(process.env.ZEROS_HOST_PROFILE).toBe(savedEnv.ZEROS_HOST_PROFILE);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("keeps the profile owned when zeros.db fails to close after the host database fails", () => {
    const root = profileRoot();
    const file = path.join(root, "data", "host.db");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const existing = openSqlite(file);
    existing.exec("CREATE TABLE remote_receipts (operation_id TEXT PRIMARY KEY)");
    existing.close();
    const stuck = () => { throw new Error("close failed"); };
    expect(() => openHostProfile({ root }, { closeDb: stuck })).toThrow("close failed");
    expect(() => acquireHostProfileLock(hostProfileLayout(root))).toThrow(HostProfileBusyError);
    expect(process.env.ZEROS_HOST_PROFILE).toBe(hostProfileLayout(root).root);
  });

  it("refuses to start a new ledger after a profile's initialized one is lost", () => {
    const root = profileRoot();
    const first = openHostProfile({ root });
    const marker = hostLedgerMarkerFile(first.layout);
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toMatchObject({ version: 1, initializedBy: first.bootId, ledgerId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    if (!onWindows) expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
    first.hostDb.prepare(`INSERT INTO remote_receipts (operation_id, controller_id, host_id, profile_id, payload_digest,
      target_kind, repository_id, state, boot_id, accepted_at, recorded_at)
      VALUES ('00000000-0000-4000-8000-000000000020', '00000000-0000-4000-8000-000000000004',
        '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', ?, 'repository', 'web',
        'succeeded', ?, 1, 2)`).run("a".repeat(64), first.bootId);
    first.release();
    const file = path.join(root, "data", "host.db");
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
    expect(() => openHostProfile({ root })).toThrow(HostLedgerMissingError);
    expect(fs.existsSync(file)).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
    acquireHostProfileLock(hostProfileLayout(root)).release();
    // An empty replacement is refused too, and is never migrated into a fresh ledger.
    openSqlite(file).close();
    expect(() => openHostProfile({ root })).toThrow(HostLedgerMissingError);
    const probe = openSqlite(file);
    expect(probe.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()).toEqual({ n: 0 });
    probe.close();
  });

  it("refuses a lost data folder even though its ledger marker lives outside it", () => {
    const root = profileRoot();
    openHostProfile({ root }).release();
    fs.rmSync(path.join(root, "data"), { recursive: true, force: true });
    expect(() => openHostProfile({ root })).toThrow(HostLedgerMissingError);
    // Refused before data/ or zeros.db is recreated.
    expect(fs.existsSync(path.join(root, "data"))).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
  });

  it("refuses two profiles whose ledgers were exchanged, without writing either ledger", () => {
    const a = profileRoot(path.join(temp(), "a")), b = profileRoot(path.join(temp(), "b"));
    openHostProfile({ root: a }).release();
    openHostProfile({ root: b }).release();
    const db = (root: string) => path.join(root, "data", "host.db");
    for (const suffix of ["", "-wal", "-shm"]) {
      const fromA = `${db(a)}${suffix}`, fromB = `${db(b)}${suffix}`, swap = `${fromA}.swap`;
      if (!fs.existsSync(fromA) && !fs.existsSync(fromB)) continue;
      fs.renameSync(fromA, swap);
      fs.renameSync(fromB, fromA);
      fs.renameSync(swap, fromB);
    }
    const bytes = (file: string) => fs.readFileSync(file).toString("base64");
    const before = [bytes(db(a)), bytes(db(b))];
    expect(() => openHostProfile({ root: a })).toThrow(HostLedgerMismatchError);
    expect(() => openHostProfile({ root: b })).toThrow(HostLedgerMismatchError);
    expect([bytes(db(a)), bytes(db(b))]).toEqual(before);
    expect(isZerosDbOpen()).toBe(false);
    acquireHostProfileLock(hostProfileLayout(a)).release();
  }, windowsTimeout(90_000));

  it("refuses a ledger marker that names no ledger", () => {
    const root = profileRoot();
    openHostProfile({ root }).release();
    const marker = hostLedgerMarkerFile(hostProfileLayout(root));
    fs.writeFileSync(marker, JSON.stringify({ version: 1, initializedBy: "x" }));
    expect(() => openHostProfile({ root })).toThrow(HostLedgerMismatchError);
    expect(fs.readFileSync(marker, "utf8")).toContain("initializedBy");
  });

  it("keeps the profile owned when the marker fails to publish and host.db fails to close", () => {
    const root = profileRoot();
    let handle: { close(): void } | undefined;
    const stuck = (db: { close(): void }) => { handle = db; throw new Error("close failed"); };
    const failWrite = () => { throw new Error("marker write failed"); };
    expect(() => openHostProfile({ root }, { writeMarker: failWrite, closeHostDb: stuck })).toThrow(DatabaseCloseUncertainError);
    expect(() => acquireHostProfileLock(hostProfileLayout(root))).toThrow(HostProfileBusyError);
    expect(process.env.ZEROS_HOST_PROFILE).toBe(hostProfileLayout(root).root);
    expect(fs.existsSync(hostLedgerMarkerFile(hostProfileLayout(root)))).toBe(false);
    handle?.close();
  });

  it("releases the profile when only the marker fails to publish, and the next start finishes", () => {
    const root = profileRoot();
    const failWrite = () => { throw new Error("marker write failed"); };
    expect(() => openHostProfile({ root }, { writeMarker: failWrite })).toThrow("marker write failed");
    expect(isZerosDbOpen()).toBe(false);
    acquireHostProfileLock(hostProfileLayout(root)).release();
    const next = openHostProfile({ root });
    const marker = JSON.parse(fs.readFileSync(hostLedgerMarkerFile(next.layout), "utf8"));
    expect(marker.ledgerId).toBe((next.hostDb.prepare("SELECT ledger_id FROM host_ledger_identity").get() as { ledger_id: string }).ledger_id);
    next.release();
  });

  it("finishes an initialization that stopped before its marker was written", () => {
    const root = profileRoot();
    const first = openHostProfile({ root });
    const marker = hostLedgerMarkerFile(first.layout);
    first.release();
    fs.rmSync(marker);
    const second = openHostProfile({ root });
    expect(fs.existsSync(marker)).toBe(true);
    expect(JSON.parse(fs.readFileSync(marker, "utf8")).initializedBy).toBe(second.bootId);
    second.release();
  });

  it("refuses a linked ledger marker", () => {
    const root = profileRoot();
    openHostProfile({ root }).release();
    const marker = hostLedgerMarkerFile(hostProfileLayout(root));
    const target = path.join(temp(), "elsewhere.json");
    fs.writeFileSync(target, "{}");
    fs.rmSync(marker);
    fs.symlinkSync(target, marker);
    expect(() => openHostProfile({ root })).toThrow(/is a link/);
    expect(fs.readFileSync(target, "utf8")).toBe("{}");
  });

  it("refuses a linked host database", () => {
    const root = profileRoot();
    const target = path.join(temp(), "other.db");
    fs.writeFileSync(target, "");
    fs.mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
    fs.symlinkSync(target, path.join(root, "data", "host.db"));
    expect(() => openHostProfile({ root })).toThrow(/is a link/);
    expect(fs.readFileSync(target, "utf8")).toBe("");
  });

  it("refuses a desktop profile before taking any lock", () => {
    const home = path.join(temp(), "home");
    if (onWindows) fs.mkdirSync(path.join(home, ".zeros"), { recursive: true });
    const root = profileRoot(path.join(home, ".zeros", "host"));
    expect(() => openHostProfile({ root }, { isolation: { home, platform: "darwin", env: {} } })).toThrow(HostProfileError);
    expect(untouched(root)).toBe(true);
  });

  it("refuses tables without a migration record instead of treating them as fresh", () => {
    const root = profileRoot();
    const file = path.join(root, "data", "zeros.db");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const existing = openSqlite(file);
    existing.exec("CREATE TABLE chats (id TEXT PRIMARY KEY); INSERT INTO chats VALUES ('kept')");
    existing.close();
    expect(() => openHostProfile({ root })).toThrow(UnsupportedDatabaseSchemaError);
    const after = openSqlite(file, { readonly: true });
    try {
      expect(after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()).toEqual([{ name: "chats" }]);
    } finally {
      after.close();
    }
    expect(isZerosDbOpen()).toBe(false);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("keeps the desktop's handling of an unversioned database", () => {
    const file = path.join(temp(), "zeros.db");
    const existing = openSqlite(file);
    existing.exec("CREATE TABLE chats (id TEXT PRIMARY KEY)");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warn.mockClear();
    expect(backupBeforeMigrations(existing, file, latestSchemaVersion())).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    existing.close();
  });

  it("refuses a schema newer than this engine", () => {
    const root = profileRoot();
    const file = path.join(root, "data", "zeros.db");
    const first = openHostProfile({ root });
    first.db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, 'from the future')").run(latestSchemaVersion() + 1);
    first.release();
    expect(() => openHostProfile({ root })).toThrow(/newer than this engine/);
    expect(version(file)).toBe(latestSchemaVersion() + 1);
  });

  it("keeps the profile owned while closing the database fails, then releases on retry", () => {
    const root = profileRoot();
    let fail = true;
    const host = openHostProfile({ root }, { closeDb: () => { if (fail) throw new Error("close failed"); closeZerosDbStrict(); } });
    expect(() => host.release()).toThrow("close failed");
    expect(() => acquireHostProfileLock(host.layout)).toThrow(HostProfileBusyError);
    expect(process.env.ZEROS_DATA_DIR).toBe(host.layout.dataDir);
    fail = false;
    host.release();
    expect(isZerosDbOpen()).toBe(false);
    expect(process.env.ZEROS_DATA_DIR).toBe(savedEnv.ZEROS_DATA_DIR);
    acquireHostProfileLock(host.layout).release();
  });

  const journalMode = (file: string) => {
    const db = openSqlite(file, { readonly: true });
    try { return db.pragma("journal_mode", { simple: true }); }
    finally { db.close(); }
  };
  const tables = (file: string) => {
    const db = openSqlite(file, { readonly: true });
    try { return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(); }
    finally { db.close(); }
  };
  /** A database written before host admission, in SQLite's default rollback journal. */
  function existingDatabase(root: string, sql: string) {
    const file = path.join(root, "data", "zeros.db");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const db = openSqlite(file);
    db.exec(sql);
    db.close();
    return file;
  }

  it.each([
    ["version 0", "0"],
    ["a negative version", "-1"],
    ["a fractional version", "1.5"],
    ["a text version", "'one'"],
    ["a missing version", "NULL"],
  ])("refuses a populated database whose migration record holds %s, before changing its journal", (_label, value) => {
    const root = profileRoot();
    const file = existingDatabase(root, `CREATE TABLE schema_migrations (version, name TEXT); INSERT INTO schema_migrations VALUES (${value}, 'odd'); CREATE TABLE chats (id TEXT); INSERT INTO chats VALUES ('kept')`);
    expect(() => openHostProfile({ root })).toThrow(/version this engine cannot read/);
    expect(journalMode(file)).toBe("delete");
    expect(tables(file)).toEqual([{ name: "chats" }, { name: "schema_migrations" }]);
    expect(isZerosDbOpen()).toBe(false);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("counts a table whose name only looks like SQLite's own as user data", () => {
    const root = profileRoot();
    const file = existingDatabase(root, "CREATE TABLE sqliteX (id TEXT); INSERT INTO sqliteX VALUES ('kept')");
    expect(() => openHostProfile({ root })).toThrow(/no migration record/);
    expect(journalMode(file)).toBe("delete");
    expect(tables(file)).toEqual([{ name: "sqliteX" }]);
  });

  it("leaves an unversioned database's journal unchanged when it refuses it", () => {
    const root = profileRoot();
    const file = existingDatabase(root, "CREATE TABLE chats (id TEXT)");
    expect(() => openHostProfile({ root })).toThrow(UnsupportedDatabaseSchemaError);
    expect(journalMode(file)).toBe("delete");
  });

  it("refuses a profile a desktop launch in this process points its data at", () => {
    const root = profileRoot();
    const file = existingDatabase(root, "CREATE TABLE chats (id TEXT); INSERT INTO chats VALUES ('desktop')");
    const before = fs.readFileSync(file);
    process.env.ZEROS_DATA_DIR = path.join(root, "data");
    expect(() => openHostProfile({ root })).toThrow(/overlaps a desktop root/);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.existsSync(path.join(root, "runtime"))).toBe(false);
    expect(process.env.ZEROS_DATA_DIR).toBe(path.join(root, "data"));
  });

  it("refuses a profile inside where a linked desktop profile really lives", () => {
    const base = temp();
    const external = path.join(base, "external");
    const file = path.join(external, "zeros.db");
    fs.mkdirSync(external, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "desktop");
    fs.symlinkSync(external, path.join(base, "desktop-link"));
    process.env.ZEROS_DATA_DIR = path.join(base, "desktop-link");
    const root = profileRoot(path.join(external, "host"));
    expect(() => openHostProfile({ root })).toThrow(/overlaps a desktop root/);
    expect(fs.readFileSync(file, "utf8")).toBe("desktop");
    expect(untouched(root)).toBe(true);
  });

  it("resolves a relative desktop override against the working folder before refusing", () => {
    const base = temp();
    const root = profileRoot(path.join(base, "profile"));
    const file = existingDatabase(root, "CREATE TABLE chats (id TEXT); INSERT INTO chats VALUES ('desktop')");
    const before = fs.readFileSync(file);
    process.env.ZEROS_WORKSPACES_DIR = path.join("profile", "workspaces");
    expect(() => openHostProfile({ root }, { desktop: { cwd: base, profileRoots: [], appData: path.join(base, "no-app-data") } }))
      .toThrow(/overlaps a desktop root/);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.existsSync(path.join(root, "runtime"))).toBe(false);
  });

  it("refuses a profile inside where a linked per-instance desktop sibling really lives", () => {
    const base = temp();
    const appData = path.join(base, "app-data");
    const external = path.join(base, "external");
    const file = path.join(external, "zeros.db");
    fs.mkdirSync(appData, { recursive: true, mode: 0o700 });
    fs.mkdirSync(external, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "sibling");
    fs.symlinkSync(external, path.join(appData, "com.zeros.local.feature-x"));
    const root = profileRoot(path.join(external, "host"));
    expect(() => openHostProfile({ root }, { desktop: { cwd: base, profileRoots: [], appData } }))
      .toThrow(/overlaps a desktop root/);
    expect(fs.readFileSync(file, "utf8")).toBe("sibling");
    expect(untouched(root)).toBe(true);
  });

  it("accepts a profile when no desktop root or sibling overlaps it", () => {
    const base = temp();
    const appData = path.join(base, "app-data");
    fs.mkdirSync(path.join(appData, "com.zeros.local.other"), { recursive: true, mode: 0o700 });
    const roots = captureDesktopRoots({}, { cwd: base, profileRoots: [], appData });
    expect(roots).toContain(path.join(appData, "com.zeros.local.other"));
    expect(() => assertNoDesktopOverlap(hostProfileLayout(path.join(base, "host")), roots)).not.toThrow();
  });

  it("keeps the profile owned when host.db fails to open and then to close", () => {
    const root = profileRoot();
    const uncertain = () => { throw new DatabaseCloseUncertainError(new Error("host.db refused"), new Error("close failed")); };
    expect(() => openHostProfile({ root }, { openHostDb: uncertain })).toThrow(DatabaseCloseUncertainError);
    expect(isZerosDbOpen()).toBe(false);
    expect(() => acquireHostProfileLock(hostProfileLayout(root))).toThrow(HostProfileBusyError);
    expect(process.env.ZEROS_DATA_DIR).toBe(hostProfileLayout(root).dataDir);
  });

  it("refuses to share a process whose database is already open", () => {
    const desktop = path.join(temp(), "zeros.db");
    setZerosDbPathForTesting(desktop);
    openZerosDb();
    const root = profileRoot();
    expect(() => openHostProfile({ root })).toThrow(/needs its own process/);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });
});
