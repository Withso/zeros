import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

it("restricts the Drive exception to revoking public access to its new trigger", () => {
  const file = "0392_drive_tickets.sql";
  const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("ON FUNCTION end_drive_access", "ON FUNCTION other"))).not.toEqual([]);
  expect(lintMigrationPhase("0392_other.sql", sql)).not.toEqual([]);
});
