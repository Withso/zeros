import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { noteRestart, readRestart } from "../restart-times";

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "zeros-restart-")); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });
const note = { from: "0.1.37", pressed: 1_000_000, ended: 1_000_400 };

it("says once how long the update took from the press", () => {
  noteRestart(folder, note);
  expect(readRestart(folder, "0.1.38", 1_006_250)).toBe("updated from 0.1.37 to 0.1.38: after the press 0.4 s until the old app ended and 6.3 s until the new window");
  expect(readdirSync(folder)).toEqual([]);
  expect(readRestart(folder, "0.1.38", 1_006_250)).toBeNull();
});

it("says so when the same version came back", () => {
  noteRestart(folder, note);
  expect(readRestart(folder, "0.1.37", 1_006_000)).toContain("restarted, but it is still 0.1.37: after the press");
});

it("says nothing about a restart long ago, a clock set back or a damaged note", () => {
  for (const now of [1_000_000 + 11 * 60_000, 999_000]) { noteRestart(folder, note); expect(readRestart(folder, "0.1.38", now)).toBeNull(); }
  writeFileSync(join(folder, "restart.json"), "{}");
  expect(readRestart(folder, "0.1.38")).toBeNull();
  noteRestart(join(folder, "missing"), note);
});
