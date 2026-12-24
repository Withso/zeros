import { posix } from "node:path";
import type { Tx } from "../../db.js";
import { PERSON_MAY_CONNECT } from "../../remote-hosts/staff.js";
import { deviceSignInLive } from "./machine-sign-in.js";
import { CLOUD_V2_LIVE_ACCESS } from "../workspace-access.js";
import { CLOUD_V2_HOME_PATH, workspaceRootPath } from "../workspace-layout.js";
import type { LocalCommandOutcome, WorkspaceCommandFailure, WorkspaceCommandTarget } from "./contract.js";

const name = (table: string) => `coalesce('w-'||${table}.number,${table}.name)`;
/** `table` is a workspace that person `person` may run a command in: their own, in use, and no bot's. The subquery names it `w` for the access term. */
const theirs = (table: string, person: string) => `EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=${table}.id AND w.creator_user_id=${person}
  AND w.bot_parent IS NULL AND w.archived_at IS NULL AND w.state NOT IN ('failed','deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}
  AND ${PERSON_MAY_CONNECT(person)})`;
const CAPABLE = "coalesce(tw.worker_boot_id=ANY(tw.workspace_command_boot_ids),false)";
/** Awake on a worker from before these commands. */
const OUTDATED = `(tw.state='running' AND NOT ${CAPABLE})`;
const ASLEEP = "tw.state IN ('stopped','stopping')";

export type WorkspaceTargetRow = { target_workspace_id: string | null; target_label: string | null; target_title: string | null;
  target_state: string | null; target_theirs: boolean; target_outdated: boolean; target_asleep: boolean; target_current_boot_id: string | null;
  target_repository: string | null; target_folder: string | null; target_checkout_path: string | null;
  approved_at: Date | null; approved_digest: string | null; started_at: Date | null; start_id: string | null; target_boot_id: string | null };
/** For `r` with its target workspace joined as `tw` and its asking one as `w`. */
export const WORKSPACE_TARGET_COLUMNS = `${name("tw")} AS target_label,tw.title AS target_title,tw.state AS target_state,
  coalesce(tw.org_id=w.org_id AND ${theirs("tw", "r.sender_user_id")},false) AS target_theirs,coalesce(${OUTDATED},false) AS target_outdated,
  coalesce(${ASLEEP},false) AS target_asleep,tw.worker_boot_id AS target_current_boot_id,
  tw.repository AS target_repository,tw.folder AS target_folder,tw.checkout_path AS target_checkout_path`;

type Ending = { outcome: LocalCommandOutcome; error?: WorkspaceCommandFailure; mayHaveRun?: boolean };
/** How an open command for another workspace has ended by now, or null. */
export function workspaceCommandEnd(row: WorkspaceTargetRow & { phase: string; fences_valid: boolean; run_deadline: Date | null; approval_deadline: Date; checked_at: Date }): Ending | null {
  const notStarted: Ending = { outcome: "failed", error: "workspace_not_started" };
  if (row.started_at) {
    if (row.target_state !== "running" || row.target_current_boot_id !== row.target_boot_id) return { outcome: "interrupted", mayHaveRun: true };
    if (!row.fences_valid || !row.target_theirs) return { outcome: "cancelled" };
    return row.run_deadline! <= row.checked_at ? { outcome: "command_timed_out" } : null;
  }
  if (!row.fences_valid) return { outcome: "cancelled" };
  if (!row.target_theirs) return notStarted;
  if (row.phase === "pending") return row.approval_deadline <= row.checked_at ? { outcome: "approval_timed_out" } : null;
  if (row.target_outdated) return { outcome: "failed", error: "workspace_outdated" };
  // Stopped again after the yes, or never awake in time.
  return row.target_state === "stopped" || row.run_deadline! <= row.checked_at ? notStarted : null;
}

export type WorkspaceCommandTargetFound = { id: string; name: string };
const candidates = `FROM cloud_v2_workspaces tw JOIN cloud_v2_workspaces asker ON asker.id=$1 AND asker.org_id=tw.org_id
  WHERE tw.id<>asker.id AND ${theirs("asker", "$2")} AND ${theirs("tw", "$2")}`;

/** The one workspace of this person that `named` means: its name, else its title. */
export async function findWorkspaceTarget(tx: Tx, asker: { id: string }, userId: string, named: string):
  Promise<WorkspaceCommandTargetFound | { error: WorkspaceCommandFailure; mac?: string; workspaces?: string[] }> {
  const { rows } = await tx.query<{ id: string; name: string; title: string | null; outdated: boolean }>(`SELECT tw.id,${name("tw")} AS name,tw.title,${OUTDATED} AS outdated
    ${candidates} AND ($3 IN (${name("tw")},tw.title,${name("tw")}||' · '||tw.title)) ORDER BY tw.created_at DESC,tw.id LIMIT 20`, [asker.id, userId, named]);
  const exact = rows.filter(row => row.name === named), matches = exact.length ? exact : rows, found = matches[0];
  if (!found) return { error: "workspace_not_found" };
  if (matches.length > 1) return { error: "workspace_ambiguous", workspaces: matches.map(row => row.title ? `${row.name} · ${row.title}` : row.name) };
  if (found.outdated) return { error: "workspace_outdated", mac: found.name.slice(0, 128) };
  const app = await tx.query(`SELECT 1 FROM local_command_devices d JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=d.provider_session_id AND s.user_id=d.user_id
    WHERE d.user_id=$1 AND d.revoked_at IS NULL AND d.machine_ref IS NULL AND d.workspace_commands_instance_id=d.instance_id
      AND ${deviceSignInLive("s", "d")} LIMIT 1`, [userId]);
  return app.rowCount ? { id: found.id, name: found.name.slice(0, 128) } : { error: "no_approver", mac: found.name.slice(0, 128) };
}

export async function listWorkspaceTargets(tx: Tx, asker: { id: string }, userId: string): Promise<WorkspaceCommandTarget[]> {
  return (await tx.query<{ name: string; title: string | null; asleep: boolean }>(`SELECT ${name("tw")} AS name,tw.title,${ASLEEP} AS asleep
    ${candidates} AND NOT ${OUTDATED} ORDER BY coalesce(tw.active_at,tw.created_at) DESC,tw.id LIMIT 20`, [asker.id, userId])).rows
    .map(row => ({ kind: "workspace", name: row.name.slice(0, 128), title: row.title?.slice(0, 128) ?? null, state: row.asleep ? "sleeping" : "running" }));
}

export async function openWorkspaceCommands(tx: Tx, targetId: string): Promise<number> {
  return (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM local_command_requests WHERE target_workspace_id=$1 AND phase IN ('pending','claimed')", [targetId])).rows[0]!.n;
}

/** Where the command runs, in full: agents there start in the project folder, and a relative folder counts from it. */
export function workspaceCommandFolder(row: WorkspaceTargetRow, cwd: string | undefined): string {
  const root = workspaceRootPath({ repository: row.target_repository!, folder: row.target_folder, checkoutFolder: row.target_checkout_path });
  if (cwd === undefined) return root;
  return cwd === "~" ? CLOUD_V2_HOME_PATH : cwd.startsWith("~/") ? posix.join(CLOUD_V2_HOME_PATH, cwd.slice(2)) : posix.resolve(root, cwd);
}

/** An approved command waits to start in workspace `workspaceId`. */
export async function workspaceCommandWaits(tx: Tx, workspaceId: string): Promise<boolean> {
  return !!(await tx.query("SELECT 1 FROM local_command_requests WHERE target_workspace_id=$1 AND phase='claimed' AND started_at IS NULL LIMIT 1", [workspaceId])).rowCount;
}
