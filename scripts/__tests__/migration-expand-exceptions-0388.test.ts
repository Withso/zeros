import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

it("restricts the usage exceptions to the two new objects", () => {
  const file = "0388_organization_usage.sql";
  const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("ON organization_usage FROM PUBLIC", "ON users FROM PUBLIC"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("ON FUNCTION record_usage", "ON FUNCTION other"))).not.toEqual([]);
  expect(lintMigrationPhase("0388_other.sql", sql)).not.toEqual([]);
});
