import { workspaceOp } from "../../platform/bridge/workspace-bridge";
import type { RuntimeClient } from "../../platform/bridge/ws-client";
import { rememberCursorCommitCredit } from "../agent/cursor-commit-credit-preference";

export interface CursorCommitCredit {
  enabled: boolean;
}

function confirm(result: CursorCommitCredit): CursorCommitCredit {
  if (typeof result?.enabled !== "boolean") throw new Error("Cursor's credit setting is unavailable.");
  rememberCursorCommitCredit(result.enabled);
  return { enabled: result.enabled };
}

export async function readCursorCommitCredit(bridge: RuntimeClient): Promise<CursorCommitCredit> {
  return confirm(await workspaceOp(bridge, "cursor.credit.read") as CursorCommitCredit);
}

export async function writeCursorCommitCredit(bridge: RuntimeClient, enabled: boolean): Promise<CursorCommitCredit> {
  return confirm(await workspaceOp(bridge, "cursor.credit.write", { enabled }) as CursorCommitCredit);
}
