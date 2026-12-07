import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { envForChatSettings } from "../model-catalog";
import { lastCursorCommitCredit, rememberCursorCommitCredit } from "../cursor-commit-credit-preference";

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
});
afterEach(() => vi.unstubAllGlobals());

it("carries the last confirmed Cursor credit to Cursor chats only", () => {
  const env = (agentId: string) => envForChatSettings({ agentId, model: null, effort: "high", initialize: null });
  expect(lastCursorCommitCredit()).toBeUndefined();
  expect(env("cursor").ZEROS_CURSOR_COMMIT_CREDIT).toBeUndefined();
  rememberCursorCommitCredit(false);
  expect(env("cursor").ZEROS_CURSOR_COMMIT_CREDIT).toBe("0");
  expect(env("claude").ZEROS_CURSOR_COMMIT_CREDIT).toBeUndefined();
  rememberCursorCommitCredit(true);
  expect(env("cursor").ZEROS_CURSOR_COMMIT_CREDIT).toBe("1");
});
