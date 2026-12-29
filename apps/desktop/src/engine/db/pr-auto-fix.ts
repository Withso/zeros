// The Auto-fix switch of a pull request, and how far Zeros got with its newest commit. One row for each pull request:
// two workspaces with the same one share it. Local only, never synced.

import { openZerosDb } from "./index";

export interface AutoFixRow {
  /** `owner/repo#number`, in lower case. */
  pullRequest: string;
  workspaceId: string;
  /** The chat that was open when it was switched on. */
  chatId: string;
  branch: string;
  /** Notes sent since the last pass, the person's last push from here, or the switching-on. */
  tries: number;
  pausedAt: number | null;
  /** The last commit that was dealt with: a chat hears about it once. */
  toldHead: string | null;
  /** `claimed`: written before the note is sent, and never sent again from there. `told`: the chat has it.
   *  `ended`: its turn is over. `skipped`: this commit started nothing. */
  toldState: "claimed" | "told" | "ended" | "skipped" | null;
  toldTurnId: string | null;
  /** The checks those notes were about. */
  toldChecks: string[];
  /** The workspace's newest pushed commit that has been judged: the person's own gives new tries once. */
  pushedHead: string | null;
  /** Tells one switching-on from the next. */
  switchedOnAt: number;
}

const COLUMNS = {
  pullRequest: "pull_request", workspaceId: "workspace_id", chatId: "chat_id", branch: "branch", tries: "tries", pausedAt: "paused_at",
  toldHead: "told_head", toldState: "told_state", toldTurnId: "told_turn_id", toldChecks: "told_checks", pushedHead: "pushed_head",
  switchedOnAt: "switched_on_at",
} as const satisfies Record<keyof AutoFixRow, string>;
const FIELDS = Object.keys(COLUMNS) as (keyof AutoFixRow)[];
const SELECT = `SELECT ${FIELDS.map((field) => `${COLUMNS[field]} AS ${field}`).join(", ")} FROM pr_auto_fix`;

const read = (row: unknown): AutoFixRow => ({ ...(row as AutoFixRow), toldChecks: JSON.parse((row as { toldChecks: string }).toldChecks) as string[] });
const stored = (row: AutoFixRow) => ({ ...row, toldChecks: JSON.stringify(row.toldChecks) });

export function getAutoFix(pullRequest: string): AutoFixRow | null {
  const row = openZerosDb().prepare(`${SELECT} WHERE pull_request = ?`).get(pullRequest);
  return row ? read(row) : null;
}

export const listAutoFix = (): AutoFixRow[] => openZerosDb().prepare(SELECT).all().map(read);

export function saveAutoFix(row: AutoFixRow): void {
  openZerosDb().prepare(`INSERT OR REPLACE INTO pr_auto_fix (${FIELDS.map((field) => COLUMNS[field]).join(", ")})
    VALUES (${FIELDS.map((field) => `@${field}`).join(", ")})`).run(stored(row));
}

/** The row afterwards, or null when it is no longer as `row` was read: of two that want the same change, one makes it. */
export function changeAutoFix(row: AutoFixRow, patch: Partial<Omit<AutoFixRow, "pullRequest" | "switchedOnAt">>): AutoFixRow | null {
  const next = { ...row, ...patch };
  const asRead = Object.fromEntries(FIELDS.map((field) => [`was_${field}`, stored(row)[field]]));
  const { changes } = openZerosDb().prepare(`UPDATE pr_auto_fix SET ${FIELDS.map((field) => `${COLUMNS[field]} = @${field}`).join(", ")}
    WHERE ${FIELDS.map((field) => `${COLUMNS[field]} IS @was_${field}`).join(" AND ")}`).run({ ...stored(next), ...asRead });
  return changes === 1 ? next : null;
}

export const deleteAutoFix = (row: AutoFixRow): boolean => openZerosDb()
  .prepare("DELETE FROM pr_auto_fix WHERE pull_request = ? AND switched_on_at = ?").run(row.pullRequest, row.switchedOnAt).changes === 1;
