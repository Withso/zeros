import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

const file = "0375_cloud_v2_bot_model_selection.sql";
const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");

it("limits the model selection exception to the exact scoped Bot trigger", () => {
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  expect(lintMigrationPhase("0375_other.sql", sql)).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("'fast'", "'request_hash'"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("OLD.revision + 1", "OLD.revision"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql.replace("app_current_user()", "OLD.owner_user_id"))).not.toEqual([]);
  expect(lintMigrationPhase(file, sql + "\nDELETE FROM cloud_v2_bots;")).not.toEqual([]);
});
