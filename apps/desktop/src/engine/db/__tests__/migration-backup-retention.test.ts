import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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

it("keeps the copy an update's first start made, however often a failing version is started, and removes none", () => {
  const folder = mkdtempSync(join(tmpdir(), "zeros-copies-")), file = join(folder, "host.db");
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(file, "old");
  const older = ["1", "2"].map(day => `${file}.pre-migration-v3-2026121${day}T000000000Z.bak`);
  for (const copy of older) writeFileSync(copy, "older");
  const db = { prepare: () => ({ get: () => ({ found: 1 }), all: () => [{ version: 3 }], run: (target: string) => copyFileSync(file, target) }) } as unknown as Parameters<typeof prepareMigrationBackup>[0];
  const start = (second: number) => prepareMigrationBackup(db, file, 4, () => new Date(1_800_000_000_000 + second * 1000), older.map(copy => basename(copy)));
  const first = start(0);
  writeFileSync(file, "half migrated");
  expect([start(30), start(90)]).toEqual([first, first]);
  expect(first.outcome === "created" && readFileSync(first.file, "utf8")).toBe("old");
  expect(migrationBackups(file)).toHaveLength(3);
});
