import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

it("pins the runtime assignment function and restricts its privileges", () => {
  const file = "0387_ops_organization_plans.sql";
  const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("IS DISTINCT FROM 'on'", "<> 'on'"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("staff_role='platform_owner'", "staff_role='developer'"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("DELETE FROM public.organization_plans WHERE org_id=target_org", "DELETE FROM public.organization_plans"))).not.toEqual([]);
  expect(lintMigrationPhase("0387_other.sql", sql)).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("FROM PUBLIC;", "FROM zeros_app;"))).not.toEqual([]);
});
