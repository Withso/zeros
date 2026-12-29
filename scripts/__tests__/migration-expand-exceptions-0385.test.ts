import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

it("limits the awake migration exceptions to the new tables and trigger functions", () => {
  const file = "0385_cloud_awake_periods.sql";
  const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase(file, sql.replace(" WHERE org_id=OLD.id", ""))).not.toEqual([]);
  expect(lintMigrationPhase("0385_other.sql", sql)).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("REVOKE ALL ON cloud_awake_periods,", "REVOKE ALL ON users,"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("FUNCTION record_cloud_awake_edge(),", "FUNCTION app_is_system(),"))).not.toEqual([]);
});
