import type Database from "better-sqlite3";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const migration = vi.hoisted(() => ({ fail: false, handle: null as Database.Database | null }));
vi.mock("../../db/migrations", async original => {
  const actual = await original<typeof import("../../db/migrations")>();
  return {
    ...actual,
    runMigrations(db: Database.Database) {
      migration.handle = db;
      if (migration.fail) throw new Error("migration failed");
      actual.runMigrations(db);
    },
  };
});

import { closeZerosDb, isZerosDbOpen, openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { hostProfileEnv, hostProfileLayout } from "../profile";
import { acquireHostProfileLock } from "../profile-lock";
import { openHostProfile } from "../start";

const ENV_NAMES = Object.keys(hostProfileEnv(hostProfileLayout("/x")));
const saved = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
const dirs: string[] = [];
afterEach(() => {
  migration.fail = false;
  migration.handle = null;
  closeZerosDb();
  setZerosDbPathForTesting(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-init-")));
  dirs.push(dir);
  return dir;
}

describe("a failure after SQLite opens", () => {
  it("closes the host's handle, restores the environment and releases the profile", () => {
    const root = path.join(temp(), "profile");
    migration.fail = true;
    expect(() => openHostProfile({ root })).toThrow("migration failed");
    expect(migration.handle?.open).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
    for (const name of ENV_NAMES) expect(process.env[name]).toBe(saved[name]);
    acquireHostProfileLock(hostProfileLayout(root)).release();
  });

  it("closes the desktop's handle too", () => {
    setZerosDbPathForTesting(path.join(temp(), "zeros.db"));
    migration.fail = true;
    expect(() => openZerosDb()).toThrow("migration failed");
    expect(migration.handle?.open).toBe(false);
    expect(isZerosDbOpen()).toBe(false);
  });
});
