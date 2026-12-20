import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../db/migration-backup", async original => ({
  ...await original<typeof import("../../db/migration-backup")>(),
  prepareMigrationBackup: () => ({ outcome: "failed", error: new Error("disk full") }),
}));

import { MigrationBackupRequiredError } from "../../db/database";
import { openSqlite } from "../../db/sqlite";
import { openHostStateDb, readHostLedgerId } from "../host-db";
import { hostDbAtVersion1 } from "./host-db-fixtures";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

it("stops before migrating host.db when the shared backup step fails", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-db-backup-"));
  dirs.push(dir);
  const file = path.join(dir, "host.db");
  expect(() => openHostStateDb(file, { bootId: randomUUID() })).toThrow(MigrationBackupRequiredError);
  const probe = openSqlite(file);
  expect(probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
  probe.close();
});

it("leaves a version 1 database untouched when the backup before upgrading it fails", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-db-backup-"));
  dirs.push(dir);
  const file = path.join(dir, "host.db");
  const ledgerId = randomUUID();
  hostDbAtVersion1(file, ledgerId).close();
  expect(() => openHostStateDb(file, { bootId: randomUUID(), ledgerId })).toThrow(MigrationBackupRequiredError);
  const probe = openSqlite(file);
  expect(probe.prepare("SELECT version FROM schema_migrations").all()).toEqual([{ version: 1 }]);
  expect(probe.prepare("SELECT 1 FROM sqlite_master WHERE name = 'remote_workspace_reservations'").get()).toBeUndefined();
  expect(readHostLedgerId(probe)).toBe(ledgerId);
  probe.close();
});
