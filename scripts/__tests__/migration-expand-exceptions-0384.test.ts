import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

const file = "0384_organization_plan_notices.sql";
const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");

it("only expands the existing worker session trigger with membership ordering", () => {
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase(file, sql.replace(/^-- zeros-expand-exception:.*$/m, ""))).not.toEqual([]);
  expect(lintMigrationPhase("0384_other.sql", sql)).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("'created_at'", "'state'"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("'role', ", ""))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql + "\nDELETE FROM cloud_v2_workspaces;")).not.toEqual([]);
});
