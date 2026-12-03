import { describe, expect, it } from "vitest";
import { sql, SqlFragment } from "./sql-fragment.js";

describe("SqlFragment.timestamp", () => {
  it("renders a UTC instant as a timestamptz literal", () => {
    const at = new Date("2026-12-03T10:15:30.125Z");
    expect(sql`SELECT ${SqlFragment.timestamp(at)}`.text).toBe("SELECT '2026-12-03T10:15:30.125Z'::timestamptz");
  });

  it("refuses an invalid date, a year outside four digits and a non-date", () => {
    expect(() => SqlFragment.timestamp(new Date(Number.NaN))).toThrow("sql_literal_invalid");
    expect(() => SqlFragment.timestamp(new Date("+010000-01-01T00:00:00.000Z"))).toThrow("sql_literal_invalid");
    expect(() => SqlFragment.timestamp(new Date("-000001-01-01T00:00:00.000Z"))).toThrow("sql_literal_invalid");
    expect(() => SqlFragment.timestamp("2026-12-03T10:15:30.125Z" as unknown as Date)).toThrow("sql_literal_invalid");
  });
});
