import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

const file = "0386_organization_plan_access.sql";
const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");

it("pins Cloud, both seat readers and the running work checks", () => {
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase("0386_other.sql", sql)).not.toEqual([]);
  for (const annotation of sql.matchAll(/^-- zeros-expand-exception:.*\n/gm)) {
    expect(lintMigrationPhase(file, sql.replace(annotation[0], ""))).not.toEqual([]);
  }
  for (const name of ["o.cloud_workspaces_allowed", "m.role='owner'", "IF FOUND THEN RETURN held", "NEW.client_token_expires_at", "w.org_id=organization"]) {
    expect(lintMigrationPhase(file, sql.replace(name, "true"))).not.toEqual([]);
  }
});
