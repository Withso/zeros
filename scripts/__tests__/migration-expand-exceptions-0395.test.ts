import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

const file = "0395_organization_limits.sql";
const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");

it("pins who may use the usage numbers and the limit notes", () => {
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase("0395_other.sql", sql)).not.toEqual([]);
  for (const annotation of sql.matchAll(/^-- zeros-expand-exception:.*\n/gm)) {
    expect(lintMigrationPhase(file, sql.replace(annotation[0], ""))).not.toEqual([]);
  }
  expect(lintMigrationPhase(file, sql.replace("organization_limit_notes FROM PUBLIC", "organizations FROM PUBLIC"))).not.toEqual([]);
});
