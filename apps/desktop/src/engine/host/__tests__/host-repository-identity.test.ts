import type Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchRecordedFolder, persistentIdentityOf, type IdentityPlatform } from "../persistent-identity";
import { HostControllers } from "../controllers";
import { ensureHostIdentity } from "../host-db";
import { HostRepositories, HostRepositoryError, RepositoryNeedsReapprovalError } from "../repositories";
import { openHostProfile, type OpenHostProfile } from "../start";
import { downgradeHostDbToVersion6 } from "./host-db-fixtures";
import { profileRoot } from "./profile-fixtures";

const VOLUME = "3F9B2366-0000-4000-8000-000000000001";
const OTHER_VOLUME = "3F9B2366-0000-4000-8000-000000000002";

let host: OpenHostProfile | null = null;
const dirs: string[] = [];

afterEach(() => {
  host?.release();
  host = null;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

/** A Mac whose volumes this test names: the reader answers whatever `volume` holds at the time. */
function fakeMac(initial: string | null = VOLUME) {
  const state = { volume: initial, reads: 0 };
  const identity: IdentityPlatform = { platform: "darwin", volumeUuid: () => (state.reads++, state.volume) };
  return { state, identity };
}

function world(identity: IdentityPlatform) {
  const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-repo-identity-")));
  dirs.push(t);
  const repo = path.join(t, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const root = profileRoot(path.join(t, "profile"));
  const open = () => {
    host = openHostProfile({ root });
    const db = host.hostDb;
    return { db, repositories: new HostRepositories(db, { profileRoot: host.layout.root, desktopRoots: host.desktopRoots }, Date.now, identity) };
  };
  const w = { t, repo, ...open(), reopen: () => {
    host?.release();
    Object.assign(w, open());
  } };
  return w;
}

/**
 * Approves `ids` the way a host before schema 7 did: approved, then the
 * database taken back to schema 6 (no persistent identity columns at all),
 * then opened again by this host, which upgrades it.
 */
function approvedBySchema6(w: ReturnType<typeof world>, ids: Record<string, string>) {
  for (const [id, folder] of Object.entries(ids)) w.repositories.approve(id, folder);
  downgradeHostDbToVersion6(w.db);
  expect(w.db.prepare("SELECT name FROM pragma_table_info('host_repositories') WHERE name IN ('volume_uuid', 'git_birth')").all()).toEqual([]);
  w.reopen();
  for (const id of Object.keys(ids)) expect(row(w.db, id)).toMatchObject({ volume_uuid: null, git_birth: null });
}

type Row = { git_dev: string; git_ino: string; volume_uuid: string | null; git_birth: string | null; retired_at: number | null };
const row = (db: Database.Database, id: string) => db.prepare("SELECT * FROM host_repositories WHERE repository_id = ?").get(id) as Row;

/**
 * Edits a row past the fixed-row trigger, as only a reboot (a new device
 * number) or an older host version (no persistent identity) could leave it.
 */
function rewrite(db: Database.Database, sql: string, ...params: unknown[]) {
  const trigger = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'host_repositories_fixed'").get() as { sql: string }).sql;
  db.exec("DROP TRIGGER host_repositories_fixed");
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.exec(trigger);
  }
}
/** The Mac restarted: the volume holding the checkout mounted under another device number. */
const reboot = (db: Database.Database, id: string) => rewrite(db, "UPDATE host_repositories SET git_dev = '1' WHERE repository_id = ?", id);

describe("approved repositories across a macOS restart", () => {
  it("records the volume UUID and birth time at approval and stays approved after a restart", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    w.repositories.approve("a", w.repo);
    const approved = row(w.db, "a");
    expect(approved.volume_uuid).toBe(VOLUME);
    expect(approved.git_birth).toBe(fs.statSync(path.join(w.repo, ".git"), { bigint: true }).birthtimeNs.toString());

    reboot(w.db, "a");
    expect(w.repositories.root("a")).toBe(w.repo);
    expect(w.repositories.isActive("a")).toBe(true);
    expect(w.repositories.recordedRoot("a")).toBe(w.repo);
    expect(w.repositories.list()).toEqual([{ repositoryId: "a", root: w.repo, retired: false, state: "approved" }]);
  });

  it("refuses the folder after a restart when it sits on another volume or was born at another time", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    w.repositories.approve("a", w.repo);
    reboot(w.db, "a");
    mac.state.volume = OTHER_VOLUME;
    expect(() => w.repositories.root("a")).toThrow(/moved or changed/);
    expect(() => w.repositories.root("a")).not.toThrow(RepositoryNeedsReapprovalError);
    expect(w.repositories.isActive("a")).toBe(false);
    expect(w.repositories.recordedRoot("a")).toBeNull();
    expect(w.repositories.list()).toEqual([{ repositoryId: "a", root: w.repo, retired: false, state: "unavailable" }]);

    mac.state.volume = VOLUME;
    rewrite(w.db, "UPDATE host_repositories SET git_birth = '1' WHERE repository_id = 'a'");
    expect(() => w.repositories.root("a")).toThrow(/moved or changed/);
    expect(row(w.db, "a").volume_uuid).toBe(VOLUME);
  });

  it("checks the volume even when a restart hands back the same device number", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    w.repositories.approve("a", w.repo);
    mac.state.volume = OTHER_VOLUME;
    expect(w.repositories.isActive("a")).toBe(false);
    mac.state.volume = null;
    expect(w.repositories.isActive("a")).toBe(false);
  });

  it("refuses to approve on a Mac when the volume can't be identified", () => {
    const w = world(fakeMac(null).identity);
    expect(() => w.repositories.approve("a", w.repo)).toThrow(/could not be identified/);
    expect(w.repositories.list()).toEqual([]);
  });

  it("gives a schema 6 row its persistent identity once, only while its original device and inode still match", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    approvedBySchema6(w, { a: w.repo });
    // The volume can't be read right now: the row stays as it was and works for this boot.
    mac.state.volume = null;
    expect(w.repositories.root("a")).toBe(w.repo);
    expect(row(w.db, "a").volume_uuid).toBeNull();
    mac.state.volume = VOLUME;
    expect(w.repositories.root("a")).toBe(w.repo);
    const upgraded = row(w.db, "a");
    expect(upgraded.volume_uuid).toBe(VOLUME);
    // Recorded once: a later check never records it again.
    mac.state.volume = OTHER_VOLUME;
    expect(w.repositories.isActive("a")).toBe(false);
    expect(row(w.db, "a")).toEqual(upgraded);
    mac.state.volume = VOLUME;
    reboot(w.db, "a");
    expect(w.repositories.isActive("a")).toBe(true);
  });

  it("never carries a schema 6 row across a restart: it needs reapproval under a new id, with new grants", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    approvedBySchema6(w, { a: w.repo });
    reboot(w.db, "a");
    const before = row(w.db, "a");
    for (const volume of [VOLUME, OTHER_VOLUME]) {
      // Whether or not the volume is the same one, the same path and inode prove nothing.
      mac.state.volume = volume;
      expect(() => w.repositories.root("a")).toThrow(RepositoryNeedsReapprovalError);
      expect(() => w.repositories.root("a")).toThrow(/approve the folder again under a new id/);
      expect(w.repositories.isActive("a")).toBe(false);
      expect(w.repositories.recordedRoot("a")).toBeNull();
      expect(w.repositories.state("a")).toBe("needs-reapproval");
      expect(w.repositories.list()).toEqual([{ repositoryId: "a", root: w.repo, retired: false, state: "needs-reapproval" }]);
      expect(row(w.db, "a")).toEqual(before);
    }
    // Its grants can't name it, and the same folder can't be approved again while it holds the id.
    const controllers = new HostControllers(w.db, ensureHostIdentity(w.db), { repositoryActive: id => w.repositories.isActive(id) });
    expect(() => controllers.issue({ repositories: { a: ["read"] } })).toThrow();
    expect(() => w.repositories.approve("b", w.repo)).toThrow(/already approved/);
    expect(w.repositories.retire("a")).toBe(true);
    expect(w.repositories.approve("b", w.repo)).toBe(w.repo);
    expect(row(w.db, "b").volume_uuid).toBe(OTHER_VOLUME);
    expect(w.repositories.isActive("b")).toBe(true);
    expect(() => controllers.issue({ repositories: { b: ["read"] } })).not.toThrow();
  });

  it("reads a replaced checkout as unavailable, never as needing reapproval", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    approvedBySchema6(w, { a: w.repo });
    reboot(w.db, "a");
    fs.renameSync(w.repo, `${w.repo}-old`);
    fs.mkdirSync(w.repo);
    git(w.repo, "init", "-q", "-b", "main");
    expect(w.repositories.state("a")).toBe("unavailable");
    expect(w.repositories.isActive("a")).toBe(false);
    expect(row(w.db, "a").volume_uuid).toBeNull();
  });

  it("keeps the recorded persistent identity fixed once set", () => {
    const w = world(fakeMac().identity);
    w.repositories.approve("a", w.repo);
    expect(() => w.db.prepare(`UPDATE host_repositories SET volume_uuid = '${OTHER_VOLUME}' WHERE repository_id = 'a'`).run()).toThrow(/only changes by being retired/);
    expect(() => w.db.prepare("UPDATE host_repositories SET git_birth = '2' WHERE repository_id = 'a'").run()).toThrow(/only changes by being retired/);
    expect(() => w.db.prepare("UPDATE host_repositories SET volume_uuid = NULL WHERE repository_id = 'a'").run()).toThrow(/only changes by being retired/);
    expect(() => w.db.prepare("UPDATE host_repositories SET git_ino = '2' WHERE repository_id = 'a'").run()).toThrow(/only changes by being retired/);
    w.repositories.retire("a");
    expect(() => w.db.prepare("UPDATE host_repositories SET git_dev = '2' WHERE repository_id = 'a'").run()).toThrow(/only changes by being retired/);
  });
});

describe("approved repositories on other platforms", () => {
  it("record no persistent identity and treat a new device number as a different folder", () => {
    let reads = 0;
    const w = world({ platform: "linux", volumeUuid: () => (reads++, VOLUME) });
    w.repositories.approve("a", w.repo);
    expect(row(w.db, "a")).toMatchObject({ volume_uuid: null, git_birth: null });
    expect(w.repositories.root("a")).toBe(w.repo);
    rewrite(w.db, "UPDATE host_repositories SET git_dev = '1' WHERE repository_id = 'a'");
    expect(() => w.repositories.root("a")).toThrow(HostRepositoryError);
    expect(() => w.repositories.root("a")).not.toThrow(RepositoryNeedsReapprovalError);
    expect(w.repositories.list()[0]?.state).toBe("unavailable");
    expect(reads).toBe(0);
  });
});

describe("persistent folder identity", () => {
  const folder = () => {
    const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-identity-unit-")));
    dirs.push(t);
    return { t, stat: fs.lstatSync(t, { bigint: true }) };
  };
  const mac = (volume: string | null): IdentityPlatform => ({ platform: "darwin", volumeUuid: () => volume });

  it("is recorded only on macOS, and only for an identified volume", () => {
    const { t, stat } = folder();
    expect(persistentIdentityOf(t, stat, { platform: "linux", volumeUuid: () => VOLUME })).toBeNull();
    expect(persistentIdentityOf(t, stat, mac(VOLUME))).toEqual({ volumeUuid: VOLUME, birthtimeNs: stat.birthtimeNs.toString() });
    expect(() => persistentIdentityOf(t, stat, mac(null))).toThrow(/could not be identified/);
  });

  it("matches across a device change only by volume, inode and birth time", () => {
    const { t, stat } = folder();
    const birth = stat.birthtimeNs.toString();
    const recorded = { dev: `${stat.dev + 1n}`, ino: `${stat.ino}`, persistent: { volumeUuid: VOLUME, birthtimeNs: birth } };
    expect(matchRecordedFolder(recorded, t, stat, mac(VOLUME))).toBe("same");
    expect(matchRecordedFolder({ ...recorded, ino: `${stat.ino + 1n}` }, t, stat, mac(VOLUME))).toBe("different");
    expect(matchRecordedFolder(recorded, t, stat, mac(OTHER_VOLUME))).toBe("different");
    expect(matchRecordedFolder(recorded, t, stat, mac(null))).toBe("different");
    expect(matchRecordedFolder({ ...recorded, persistent: { volumeUuid: VOLUME, birthtimeNs: `${stat.birthtimeNs + 1n}` } }, t, stat, mac(VOLUME))).toBe("different");
    // A birth time only one side has isn't evidence either way.
    expect(matchRecordedFolder({ ...recorded, persistent: { volumeUuid: VOLUME, birthtimeNs: "0" } }, t, stat, mac(VOLUME))).toBe("same");
    expect(matchRecordedFolder({ ...recorded, persistent: null }, t, stat, mac(VOLUME))).toBe("different");
    expect(matchRecordedFolder(recorded, t, stat, { platform: "linux", volumeUuid: () => VOLUME })).toBe("different");
    expect(matchRecordedFolder({ dev: `${stat.dev}`, ino: `${stat.ino}`, persistent: null }, t, stat, { platform: "linux", volumeUuid: () => null })).toBe("same");
  });

  it("gives no identity to a folder replaced while its volume was being read, even on the same volume", () => {
    const { t, stat } = folder();
    const target = path.join(t, "f");
    fs.mkdirSync(target);
    const seen = fs.lstatSync(target, { bigint: true });
    const replacing: IdentityPlatform = { platform: "darwin", volumeUuid: () => {
      fs.renameSync(target, `${target}-old`);
      fs.mkdirSync(target);
      return VOLUME;
    } };
    expect(() => persistentIdentityOf(target, seen, replacing)).toThrow(/changed meanwhile/);
    fs.rmdirSync(target);
    fs.renameSync(`${target}-old`, target);
    const recorded = { dev: `${seen.dev + 1n}`, ino: `${seen.ino}`, persistent: { volumeUuid: VOLUME, birthtimeNs: "0" } };
    expect(matchRecordedFolder(recorded, target, seen, replacing)).toBe("different");
    expect(fs.readdirSync(target)).toEqual([]);
    void stat;
  });
});

describe("approved repositories replaced while the volume is read", () => {
  /** A Mac whose volume lookup swaps the checkout for a fresh repository the first `times` it runs. */
  function swappingMac(repo: string) {
    const state = { swaps: 0, armed: false };
    const identity: IdentityPlatform = { platform: "darwin", volumeUuid: () => {
      if (state.armed) {
        state.armed = false;
        state.swaps += 1;
        fs.renameSync(repo, `${repo}-${state.swaps}`);
        fs.mkdirSync(repo);
        git(repo, "init", "-q", "-b", "main");
        fs.writeFileSync(path.join(repo, "replacement"), "untouched\n");
      }
      return VOLUME;
    } };
    return { state, identity };
  }

  it("approves nothing, and leaves the replacement as it is", () => {
    const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-repo-swap-")));
    dirs.push(t);
    const repo = path.join(t, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const mac = swappingMac(repo);
    const w = { ...world(mac.identity) };
    const r = new HostRepositories(w.db, { profileRoot: host!.layout.root, desktopRoots: host!.desktopRoots }, Date.now, mac.identity);
    mac.state.armed = true;
    expect(() => r.approve("a", repo)).toThrow(/changed meanwhile/);
    expect(r.list()).toEqual([]);
    expect(fs.readFileSync(path.join(repo, "replacement"), "utf8")).toBe("untouched\n");
  });

  it("neither accepts nor records an identity for a checkout replaced during its check", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    approvedBySchema6(w, { a: w.repo });
    const swap = swappingMac(w.repo);
    const r = new HostRepositories(w.db, { profileRoot: host!.layout.root, desktopRoots: host!.desktopRoots }, Date.now, swap.identity);
    // Same boot: the backfill reads the volume, and the checkout is swapped meanwhile.
    swap.state.armed = true;
    expect(() => r.root("a")).toThrow(/moved or changed/);
    expect(row(w.db, "a").volume_uuid).toBeNull();
    expect(fs.readFileSync(path.join(w.repo, "replacement"), "utf8")).toBe("untouched\n");
    expect(r.isActive("a")).toBe(false);
  });

  it("refuses a checkout replaced while its volume is read after a restart", () => {
    const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-repo-swap-")));
    dirs.push(t);
    const repo = path.join(t, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const swap = swappingMac(repo);
    const w = world(swap.identity);
    const r = new HostRepositories(w.db, { profileRoot: host!.layout.root, desktopRoots: host!.desktopRoots }, Date.now, swap.identity);
    r.approve("a", repo);
    reboot(w.db, "a");
    swap.state.armed = true;
    expect(() => r.root("a")).toThrow(/moved or changed/);
    expect(fs.readFileSync(path.join(repo, "replacement"), "utf8")).toBe("untouched\n");
  });
});
