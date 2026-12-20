import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { migrationBackups, prepareMigrationBackup } from "../migration-backup";

it.each([
  ["host.db", "2026-12-20"], ["zeros.db", "2026-12-20"],
  ["host.db", "2026-12-23"], ["zeros.db", "2026-12-23"],
])("keeps the current %s copy and one prior backup when the clock reads %s", (name, day) => {
  const dir = mkdtempSync(join(tmpdir(), "zeros-retention-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, "current");
  const older = `${file}.pre-migration-v1-20261221T000000000Z.bak`;
  const newer = `${file}.pre-migration-v2-20261222T000000000Z.bak`;
  writeFileSync(older, "first");
  writeFileSync(newer, "second");

  // Simulate only SQLite's schema reads and copy. Retention uses the real directory.
  const db = { prepare: (sql: string) => ({
    get: () => ({ found: 1 }),
    all: () => [{ version: 3 }],
    run: (target: string) => {
      expect(sql).toBe("VACUUM INTO ?");
      copyFileSync(file, target);
    },
  }) } as unknown as Parameters<typeof prepareMigrationBackup>[0];
  const result = prepareMigrationBackup(db, file, 4, () => new Date(`${day}T00:00:00Z`));
  const current = `${file}.pre-migration-v3-${day.replace(/-/g, "")}T000000000Z.bak`;
  expect(result).toEqual({ outcome: "created", file: current });
  expect(migrationBackups(file)).toEqual(day === "2026-12-20" ? [current, newer] : [newer, current]);
  expect(readFileSync(current, "utf8")).toBe("current");
});
