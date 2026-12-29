import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeZerosDbStrict, openZerosDb, setZerosDbPathForTesting } from "../database";
import { MIGRATIONS, type Migration } from "../migrations";
import { changeAutoFix, deleteAutoFix, getAutoFix, listAutoFix, saveAutoFix, type AutoFixRow } from "../pr-auto-fix";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "zeros-auto-fix-db-")); setZerosDbPathForTesting(join(dir, "zeros.db")); });
afterEach(() => { closeZerosDbStrict(); setZerosDbPathForTesting(null); rmSync(dir, { recursive: true, force: true }); });

const row = (extra: Partial<AutoFixRow> = {}): AutoFixRow => ({
  pullRequest: "o/r#42", workspaceId: "ws", chatId: "chat", branch: "alex/fix-login", tries: 0, pausedAt: null,
  toldHead: null, toldState: null, toldTurnId: null, toldChecks: [], pushedHead: null, switchedOnAt: 1, ...extra,
});

it("keeps one switch for a pull request, whole, across a restart", () => {
  saveAutoFix(row());
  saveAutoFix(row({ pullRequest: "o/r#7" }));
  const moved = row({ workspaceId: "other", chatId: "b", tries: 2, pausedAt: 5, toldHead: "a1", toldState: "told", toldTurnId: "t", toldChecks: ["test (ubuntu-latest)", "lint \"x\""], pushedHead: "a2", switchedOnAt: 9 });
  saveAutoFix(moved);
  closeZerosDbStrict();
  expect(getAutoFix("o/r#42")).toEqual(moved);
  expect(listAutoFix().map((entry) => entry.pullRequest).sort()).toEqual(["o/r#42", "o/r#7"]);
  expect(getAutoFix("o/r#1")).toBeNull();
});

it("lets only the first of two change what both have read, and never one that was switched off and on in between", () => {
  saveAutoFix(row());
  const read = getAutoFix("o/r#42")!;
  expect(changeAutoFix(read, { toldHead: "a1", toldState: "claimed", tries: 1 })).toMatchObject({ toldHead: "a1", toldState: "claimed", tries: 1 });
  expect(changeAutoFix(read, { toldHead: "a1", toldState: "claimed", tries: 1 })).toBeNull();
  const claimed = getAutoFix("o/r#42")!;
  saveAutoFix(row({ switchedOnAt: 2, toldHead: "a1", toldState: "claimed", tries: 1 }));
  expect(changeAutoFix(claimed, { toldState: "told" })).toBeNull();
  expect(deleteAutoFix(claimed)).toBe(false);
  expect(deleteAutoFix(getAutoFix("o/r#42")!)).toBe(true);
  expect(listAutoFix()).toEqual([]);
});

it("is there for an app that has it and in nobody's way for one that lacks it", () => {
  const at = MIGRATIONS.findIndex((step) => step.name === "Auto-fix for pull requests");
  expect(at).toBeGreaterThan(0);
  const later: Migration[] = MIGRATIONS.splice(at);
  try {
    openZerosDb().prepare("INSERT INTO chats (id, folder, title, created_at, updated_at) VALUES ('old', '/f', 'old', 1, 1)").run();
    closeZerosDbStrict();
    MIGRATIONS.push(...later);
    saveAutoFix(row());
    closeZerosDbStrict();
    MIGRATIONS.splice(at);
    // The app from before opens it, works in it and leaves the switch alone.
    openZerosDb().prepare("UPDATE chats SET title = 'renamed' WHERE id = 'old'").run();
    closeZerosDbStrict();
  } finally {
    MIGRATIONS.splice(at);
    MIGRATIONS.push(...later);
  }
  expect(openZerosDb().prepare("SELECT title FROM chats").pluck().all()).toEqual(["renamed"]);
  expect(getAutoFix("o/r#42")).toEqual(row());
});
