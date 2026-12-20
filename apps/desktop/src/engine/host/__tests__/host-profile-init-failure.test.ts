import type Database from "better-sqlite3";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const migration = vi.hoisted(() => ({ fail: false, failClose: false, handle: null as Database.Database | null }));
vi.mock("../../db/migrations", async original => {
  const actual = await original<typeof import("../../db/migrations")>();
  return {
    ...actual,
    runMigrations(db: Database.Database) {
      migration.handle = db;
      if (migration.failClose) {
        const close = db.close.bind(db);
        db.close = () => {
          db.close = close;
          throw new Error("close failed");
        };
      }
      if (migration.fail) throw new Error("migration failed");
      actual.runMigrations(db);
    },
  };
});

import { closeZerosDb, closeZerosDbStrict, DatabaseCloseUncertainError, isZerosDbOpen, openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { hostProfileEnv, hostProfileLayout } from "../profile";
import { acquireHostProfileLock, HostProfileBusyError } from "../profile-lock";
import { openHostProfile } from "../start";
import { profileRoot } from "./profile-fixtures";

const ENV_NAMES = Object.keys(hostProfileEnv(hostProfileLayout("/x")));
const saved = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
const dirs: string[] = [];
afterEach(() => {
  migration.fail = false;
  migration.failClose = false;
  migration.handle = null;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  closeZerosDb();
  setZerosDbPathForTesting(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-init-")));
  dirs.push(dir);
  return dir;
}

describe("a failure after SQLite opens", () => {
  it("closes the host's handle, restores the environment and releases the profile", () => {
    const root = profileRoot(path.join(temp(), "profile"));
    migration.fail = true;
    expect(() => openHostProfile({ root })).toThrow("migration failed");
    expect(migration.handle?.open).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
    for (const name of ENV_NAMES) expect(process.env[name]).toBe(saved[name]);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("keeps the profile owned and admits no new handle when the failed handle also fails to close", () => {
    const root = profileRoot(path.join(temp(), "profile"));
    migration.fail = true;
    migration.failClose = true;
    let thrown: unknown;
    try { openHostProfile({ root }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(DatabaseCloseUncertainError);
    expect((thrown as Error).message).toMatch(/migration failed.*close failed/);
    expect(migration.handle?.open).toBe(true);
    expect(isZerosDbOpen()).toBe(true);
    expect(() => acquireHostProfileLock(hostProfileLayout(root))).toThrow(HostProfileBusyError);
    expect(process.env.ZEROS_DATA_DIR).toBe(hostProfileLayout(root).dataDir);
    migration.fail = false;
    migration.failClose = false;
    expect(() => openZerosDb()).toThrow(/could not be closed/);
    closeZerosDbStrict();
    expect(migration.handle?.open).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
  });

  it("closes the desktop's handle too", () => {
    setZerosDbPathForTesting(path.join(temp(), "zeros.db"));
    migration.fail = true;
    expect(() => openZerosDb()).toThrow("migration failed");
    expect(migration.handle?.open).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
  });
});
