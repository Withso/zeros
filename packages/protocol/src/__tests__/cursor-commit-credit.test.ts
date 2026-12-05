import { posix } from "node:path";
import { expect, it } from "vitest";
import {
  cursorCliConfigPath,
  cursorCommitCreditEnabled,
  cursorCommitCreditFromEnv,
  withCursorCommitCredit,
} from "../cursor-commit-credit";

it("finds Cursor's CLI config the way Cursor does", () => {
  expect(cursorCliConfigPath({}, "/home/me", posix.join)).toBe("/home/me/.cursor/cli-config.json");
  expect(cursorCliConfigPath({ XDG_CONFIG_HOME: "/xdg" }, "/home/me", posix.join)).toBe("/xdg/cursor/cli-config.json");
  expect(cursorCliConfigPath({ XDG_CONFIG_HOME: "/xdg", CURSOR_CONFIG_DIR: "/custom" }, "/home/me", posix.join)).toBe("/custom/cli-config.json");
  expect(cursorCliConfigPath({ CURSOR_CONFIG_DIR: "  " }, "/home/me", posix.join)).toBe("/home/me/.cursor/cli-config.json");
});

it("reads the credit as Cursor's default unless both are off", () => {
  expect(cursorCommitCreditEnabled(null)).toBe(true);
  expect(cursorCommitCreditEnabled("not json")).toBe(true);
  expect(cursorCommitCreditEnabled('{"attribution":{"attributeCommitsToAgent":false}}')).toBe(true);
  expect(cursorCommitCreditEnabled('{"attribution":{"attributeCommitsToAgent":false,"attributePRsToAgent":false}}')).toBe(false);
});

it("sets both credits and keeps every other key", () => {
  const before = JSON.stringify({ permissions: { allow: ["Shell(ls)"] }, attribution: { other: 1, attributeCommitsToAgent: true } });
  expect(JSON.parse(withCursorCommitCredit(before, false))).toEqual({
    permissions: { allow: ["Shell(ls)"] },
    attribution: { other: 1, attributeCommitsToAgent: false, attributePRsToAgent: false },
  });
  expect(JSON.parse(withCursorCommitCredit(null, true))).toEqual({ attribution: { attributeCommitsToAgent: true, attributePRsToAgent: true } });
  expect(() => withCursorCommitCredit("{ broken", false)).toThrow(SyntaxError);
  expect(() => withCursorCommitCredit("[]", false)).toThrow(SyntaxError);
});

it("reads only an explicit choice from the env", () => {
  expect(cursorCommitCreditFromEnv({ ZEROS_CURSOR_COMMIT_CREDIT: "0" })).toBe(false);
  expect(cursorCommitCreditFromEnv({ ZEROS_CURSOR_COMMIT_CREDIT: "1" })).toBe(true);
  expect(cursorCommitCreditFromEnv({ ZEROS_CURSOR_COMMIT_CREDIT: "off" })).toBeUndefined();
  expect(cursorCommitCreditFromEnv(undefined)).toBeUndefined();
});
