import type Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchRecordedFolder, persistentIdentityOf, type IdentityPlatform } from "../persistent-identity";
import { HostRepositories, HostRepositoryError, RepositoryNeedsReapprovalError } from "../repositories";
import { openHostProfile, type OpenHostProfile } from "../start";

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
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-repo-identity-")));
  dirs.push(t);
  const repo = path.join(t, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  host = openHostProfile({ root: path.join(t, "profile") });
  const db = host.hostDb;
  const repositories = new HostRepositories(db, { profileRoot: host.layout.root, desktopRoots: host.desktopRoots }, Date.now, identity);
  return { t, repo, db, repositories };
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
/** A row approved by a host before schema 7. */
const legacy = (db: Database.Database, id: string) => rewrite(db, "UPDATE host_repositories SET volume_uuid = NULL, git_birth = NULL WHERE repository_id = ?", id);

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
    // A volume UUID that no longer matches is never confirmed into a new identity.
    expect(() => w.repositories.confirm("a")).toThrow(/no longer the approved checkout/);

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

  it("gives an older row its persistent identity only while its original device and inode still match", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    w.repositories.approve("a", w.repo);
    legacy(w.db, "a");
    // The volume can't be read right now: the row stays as it was and works for this boot.
    mac.state.volume = null;
    expect(w.repositories.root("a")).toBe(w.repo);
    expect(row(w.db, "a").volume_uuid).toBeNull();
    mac.state.volume = VOLUME;
    expect(w.repositories.root("a")).toBe(w.repo);
    expect(row(w.db, "a").volume_uuid).toBe(VOLUME);
    reboot(w.db, "a");
    expect(w.repositories.isActive("a")).toBe(true);
  });

  it("asks for reapproval of an older row after a restart and lets the owner confirm the same checkout", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    w.repositories.approve("a", w.repo);
    legacy(w.db, "a");
    reboot(w.db, "a");
    expect(() => w.repositories.root("a")).toThrow(RepositoryNeedsReapprovalError);
    expect(() => w.repositories.root("a")).toThrow(/repositories confirm/);
    expect(w.repositories.isActive("a")).toBe(false);
    expect(w.repositories.recordedRoot("a")).toBeNull();
    expect(w.repositories.state("a")).toBe("needs-reapproval");
    expect(w.repositories.list()).toEqual([{ repositoryId: "a", root: w.repo, retired: false, state: "needs-reapproval" }]);
    // Never adopted silently: nothing changed until the owner confirms.
    expect(row(w.db, "a")).toMatchObject({ git_dev: "1", volume_uuid: null });

    expect(w.repositories.confirm("a")).toBe(true);
    const confirmed = row(w.db, "a");
    expect(confirmed.git_dev).toBe(fs.statSync(path.join(w.repo, ".git"), { bigint: true }).dev.toString());
    expect(confirmed.volume_uuid).toBe(VOLUME);
    expect(w.repositories.state("a")).toBe("approved");
    expect(w.repositories.root("a")).toBe(w.repo);
    // Confirming again changes nothing.
    expect(w.repositories.confirm("a")).toBe(true);
    expect(row(w.db, "a")).toEqual(confirmed);
  });

  it("refuses to confirm a checkout that replaced the approved one, an unknown id or a retired one", () => {
    const mac = fakeMac();
    const w = world(mac.identity);
    w.repositories.approve("a", w.repo);
    legacy(w.db, "a");
    reboot(w.db, "a");
    fs.renameSync(w.repo, `${w.repo}-old`);
    fs.mkdirSync(w.repo);
    git(w.repo, "init", "-q", "-b", "main");
    expect(() => w.repositories.confirm("a")).toThrow(/no longer the approved checkout/);
    expect(row(w.db, "a").volume_uuid).toBeNull();
    // Replaced, it no longer reads as only needing reapproval.
    expect(w.repositories.state("a")).toBe("unavailable");
    expect(w.repositories.confirm("missing")).toBe(false);
    expect(w.repositories.retire("a")).toBe(true);
    expect(w.repositories.confirm("a")).toBe(false);
    expect(w.repositories.state("a")).toBe("retired");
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
    expect(() => w.repositories.confirm("a")).toThrow(/no longer the approved checkout/);
    expect(w.repositories.list()[0]?.state).toBe("unavailable");
    expect(reads).toBe(0);
  });
});

describe("persistent folder identity", () => {
  const stat = (overrides: Partial<{ dev: bigint; ino: bigint; birthtimeNs: bigint }>) =>
    ({ dev: 5n, ino: 9n, birthtimeNs: 100n, ...overrides }) as fs.BigIntStats;
  const mac = (volume: string | null): IdentityPlatform => ({ platform: "darwin", volumeUuid: () => volume });

  it("is recorded only on macOS, and only for an identified volume", () => {
    expect(persistentIdentityOf("/x", stat({}), { platform: "linux", volumeUuid: () => VOLUME })).toBeNull();
    expect(persistentIdentityOf("/x", stat({}), mac(VOLUME))).toEqual({ volumeUuid: VOLUME, birthtimeNs: "100" });
    expect(() => persistentIdentityOf("/x", stat({}), mac(null))).toThrow(/could not be identified/);
  });

  it("matches across a device change only by volume, inode and birth time", () => {
    const recorded = { dev: "4", ino: "9", persistent: { volumeUuid: VOLUME, birthtimeNs: "100" } };
    expect(matchRecordedFolder(recorded, "/x", stat({}), mac(VOLUME))).toBe("same");
    expect(matchRecordedFolder(recorded, "/x", stat({ ino: 10n }), mac(VOLUME))).toBe("different");
    expect(matchRecordedFolder(recorded, "/x", stat({}), mac(OTHER_VOLUME))).toBe("different");
    expect(matchRecordedFolder(recorded, "/x", stat({}), mac(null))).toBe("different");
    expect(matchRecordedFolder(recorded, "/x", stat({ birthtimeNs: 101n }), mac(VOLUME))).toBe("different");
    // A birth time only one side has isn't evidence either way.
    expect(matchRecordedFolder(recorded, "/x", stat({ birthtimeNs: 0n }), mac(VOLUME))).toBe("same");
    expect(matchRecordedFolder({ ...recorded, persistent: null }, "/x", stat({}), mac(VOLUME))).toBe("different");
    expect(matchRecordedFolder(recorded, "/x", stat({}), { platform: "linux", volumeUuid: () => VOLUME })).toBe("different");
    expect(matchRecordedFolder({ dev: "5", ino: "9", persistent: null }, "/x", stat({}), { platform: "linux", volumeUuid: () => null })).toBe("same");
  });
});
