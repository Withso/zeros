import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lintMigrationPhase } from "../check-migration-phases";

const file = "0331_mcp_tool_loosening_keeps_turns.sql";
const sql = readFileSync(`apps/control-plane/migrations/${file}`, "utf8");

it("permits only the reviewed MCP fence replacement", () => {
  expect(lintMigrationPhase(file, sql)).toEqual([]);
  const annotation = /^-- zeros-expand-exception:[^\n]+\n/m.exec(sql)![0];
  expect(lintMigrationPhase(file, sql.replace(annotation, "")).length).toBeGreaterThan(0);
  expect(lintMigrationPhase("0331_unreviewed.sql", sql).length).toBeGreaterThan(0);
  // A different WHEN, or none, is not the reviewed statement.
  expect(lintMigrationPhase(file, sql.replace("WHEN (NOT mcp_update_only_loosens_tools(OLD, NEW))", "WHEN (false)")).length).toBeGreaterThan(0);
  expect(lintMigrationPhase(file, `${sql}\nDROP TRIGGER execution_mcp_definition_delete_fence ON organization_extensions;`).length).toBeGreaterThan(0);
});
