import { expect, it } from "vitest";
import { phases, report } from "../internal-release/c-checks.mjs";

it("admits only completed checks, never raw diagnostic values or a missing SSH verdict", () => {
  const observed = Object.fromEntries(phases.map((key: string) => [key, true]));
  const pass = { ...observed, ssh: true };
  expect(report("linux", pass, true, true).ok).toBe(true);
  expect(report("linux", observed, true, true).ok).toBe(false);
  const without = report("win32", { ...observed, ssh: "not available" }, true, true);
  expect(without).toMatchObject({ ok: true, ssh: "not available" });
  for (const phase of phases) {
    const summary = report("darwin", { ...pass, [phase]: "private", detail: "private" }, true, true);
    expect(summary.ok).toBe(false);
    expect(JSON.stringify(summary)).not.toContain("private");
  }
  expect(report("linux", pass, true, false).ok).toBe(false);
  expect(report("linux", pass, false, true).ok).toBe(false);
});
