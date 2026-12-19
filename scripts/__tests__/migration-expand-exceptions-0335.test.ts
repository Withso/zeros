import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

const file = "0335_cloud_v2_bot_turns.sql";
const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");

it("only expands the existing worker session trigger with the Bot parent column", () => {
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase(file, sql.replace(/^-- zeros-expand-exception:.*$/m, ""))).not.toEqual([]);
  expect(lintMigrationPhase("0335_other.sql", sql)).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("'bot_parent'", "'state'"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("'access_epoch', ", ""))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql + "\nDELETE FROM cloud_v2_workspaces;")).not.toEqual([]);
});
