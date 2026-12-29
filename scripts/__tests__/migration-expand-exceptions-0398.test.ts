import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

it("pins the existing Cloud entry point to the shared rule and both lookup arms", () => {
  const file = "0398_cloud_sweep_plans.sql";
  const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("ELSE public.organization_plan_rules(o.id)", "ELSE NULL"))).not.toEqual([]);
  expect(lintMigrationPhase("0398_other.sql", sql)).not.toEqual([]);
});
