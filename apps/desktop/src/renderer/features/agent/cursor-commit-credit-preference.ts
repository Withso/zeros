import { CURSOR_COMMIT_CREDIT_ENV_VAR } from "@zeros/protocol/cursor-commit-credit";

import { getSetting, setSetting } from "../../platform/settings";

const LAST_CONFIRMED_KEY = "cursor:commit-credit";

/** The choice this Mac's Cursor config last confirmed. Undefined until a
 *  read succeeds. */
export function lastCursorCommitCredit(): boolean | undefined {
  const value = getSetting<unknown>(LAST_CONFIRMED_KEY, undefined);
  return typeof value === "boolean" ? value : undefined;
}

export function rememberCursorCommitCredit(enabled: boolean): void {
  if (lastCursorCommitCredit() !== enabled) setSetting(LAST_CONFIRMED_KEY, enabled);
}

/** A cloud workspace applies this to its own Cursor config; Local Cursor
 *  reads this Mac's config itself and ignores it. */
export function cursorCommitCreditEnv(): Record<string, string> {
  const enabled = lastCursorCommitCredit();
  return enabled === undefined ? {} : { [CURSOR_COMMIT_CREDIT_ENV_VAR]: enabled ? "1" : "0" };
}
