import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

const file = "0382_organization_plans.sql";
const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");

it("allows only the new plan privilege restrictions and audit truncation guard", () => {
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase("0382_other.sql", sql)).not.toEqual([]);
  for (const annotation of sql.matchAll(/^-- zeros-expand-exception:.*\n/gm)) {
    expect(lintMigrationPhase(file, sql.replace(annotation[0], ""))).not.toEqual([]);
  }
  expect(lintMigrationPhase(file, sql.replace("REVOKE ALL ON organization_plans,", "REVOKE ALL ON users,"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("BEFORE TRUNCATE ON organization_plan_changes", "BEFORE TRUNCATE ON users"))).not.toEqual([]);
});
