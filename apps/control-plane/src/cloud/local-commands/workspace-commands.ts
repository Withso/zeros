import { createHash } from "node:crypto";
import type { z } from "zod";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemTx, type Tx } from "../../db.js";
import { LOCAL_COMMAND_LIMITS, type LocalCommandInput, type LocalDeviceBinding, type LocalMacResultSchema } from "./contract.js";
import { localUserAuthority, notFound } from "./devices.js";
import { DEVICE_APPROVAL_LIMITS } from "./machine-contract.js";
import { LOCAL_REQUEST_SNAPSHOT, localResultDigest, terminalOutcome, type CloudLocalCommands, type LocalRequestRow } from "./requests.js";
import type { WorkspaceCommandAnswer, WorkspaceCommandApprovalView, WorkspaceCommandRun } from "./workspace-contract.js";
import { workspaceCommandFolder } from "./workspace-targets.js";

/** What the target's worker needs beyond the command's own limit to end it and report. */
const REPORT_MS = 15_000;
const notAnApp = () => new HttpError(409, "approver_not_an_app", "Answer from the Zeros app");
const decided = () => new HttpError(409, "approval_decided", "This request already has an answer");
const notPending = () => new HttpError(409, "local_command_not_pending", "This local command can no longer accept that decision");

/** Everything the person's yes covers, by id. */
function commandDigest(row: LocalRequestRow & { message_id: string | null }, input: LocalCommandInput): string {
  return createHash("sha256").update(JSON.stringify(["zeros-workspace-command-v1", row.workspace_id, row.chat_id, row.message_id, row.execution_id, row.request_id,
    row.target_workspace_id, workspaceCommandFolder(row, input.cwd), input.command, row.timeout_ms])).digest("hex");
}

/** Commands for another workspace (CLOUD_V2_WORKSPACE_COMMANDS): the app's answer, and the target worker's side. */
export class CloudWorkspaceCommands {
  /** `wake` starts the person's workspace as their own Start would, or throws the refusal. */
  constructor(private readonly requests: CloudLocalCommands, private readonly wake: (tx: Tx, workspaceId: string, user: AuthedUser) => Promise<void>) {}

  private async approver(tx: Tx, user: AuthedUser, binding: LocalDeviceBinding) {
    await localUserAuthority(tx, user, true);
    const device = await this.requests.devices.verify(tx, user, binding);
    if (device.machine_ref) throw notAnApp();
    return device.workspace_commands_instance_id === device.instance_id;
  }
  private input(row: LocalRequestRow): LocalCommandInput | null {
    const notice = this.requests.notice(row);
    return notice.state === "terminal" ? null : notice.input;
  }

  /** The person's questions, or undefined for an app that didn't register for them. */
  approvals(user: AuthedUser, binding: LocalDeviceBinding): Promise<WorkspaceCommandApprovalView[] | undefined> {
    return withSystemTx(this.requests.pool, async tx => {
      if (!await this.approver(tx, user, binding)) return undefined;
      const { rows } = await tx.query<LocalRequestRow>(`${LOCAL_REQUEST_SNAPSHOT} WHERE r.sender_user_id=$1 AND r.target_kind='workspace' AND r.phase='pending'
        ORDER BY r.created_at,r.request_id LIMIT $2`, [user.id, DEVICE_APPROVAL_LIMITS.listed]);
      return rows.flatMap(row => {
        const notice = this.requests.notice(row);
        if (notice.state === "terminal") return [];
        return [{ requestId: row.request_id, workspace: notice.workspace, chat: notice.chat, input: notice.input,
          target: { id: row.target_workspace_id!, name: row.target_label!.slice(0, 120), title: row.target_title?.slice(0, 120) ?? null, asleep: row.target_asleep,
            cwd: workspaceCommandFolder(row, notice.input.cwd) },
          digest: commandDigest(row as never, notice.input), createdAt: notice.createdAt, approvalDeadline: notice.approvalDeadline }];
      });
    }, { consistentRead: true });
  }

  /** The person's answer. A yes wakes the target in the same transaction, so it is never lost between the two. */
  answer(user: AuthedUser, binding: LocalDeviceBinding, workspaceId: string, requestId: string, answer: WorkspaceCommandAnswer) {
    return withSystemTx(this.requests.pool, async tx => {
      if (!await this.approver(tx, user, binding)) throw new HttpError(409, "client_update_required", "Update Zeros to answer this");
      const target = (await tx.query<{ id: string }>(`SELECT target_workspace_id AS id FROM local_command_requests
        WHERE workspace_id=$1 AND request_id=$2 AND sender_user_id=$3 AND target_kind='workspace' AND target_workspace_id IS NOT NULL`, [workspaceId, requestId, user.id])).rows[0];
      if (!target) throw notFound();
      // Both, in one order: two workspaces may each hold a command for the other.
      await tx.query("SELECT id FROM cloud_v2_workspaces WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [[workspaceId, target.id]]);
      const row = await this.requests.settle(tx, await this.requests.row(tx, workspaceId, requestId, true));
      if (row.approved_at || row.outcome === "denied") {
        if ((answer.decision === "approve") === !!row.approved_at) return { requestId, decision: answer.decision };
        throw decided();
      }
      const input = this.input(row);
      if (row.phase !== "pending" || !input) throw notPending();
      if (commandDigest(row as never, input) !== answer.digest) throw new HttpError(409, "approval_changed", "This request changed. Look at it again");
      if (answer.decision === "deny") {
        await this.requests.finish(tx, row, { outcome: "denied", denied: true, mac: row.target_name! });
        return { requestId, decision: answer.decision };
      }
      await tx.query(`UPDATE local_command_requests SET phase='claimed',claimed_at=clock_timestamp(),approved_at=clock_timestamp(),approved_device_id=$3,approved_digest=$4,
        run_deadline=clock_timestamp()+$5*interval '1 millisecond',updated_at=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2`,
      [workspaceId, requestId, binding.deviceId, answer.digest, LOCAL_COMMAND_LIMITS.wakeMs]);
      await tx.query("SAVEPOINT wake_for_command");
      try {
        await this.wake(tx, target.id, user);
        await tx.query("SELECT pg_notify('zeros_cloud_v2_prompts',$1)", [target.id]);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        await tx.query("ROLLBACK TO SAVEPOINT wake_for_command");
        await this.requests.finish(tx, await this.requests.row(tx, workspaceId, requestId), { outcome: "failed", error: "workspace_not_started", mac: row.target_name! });
      }
      return { requestId, decision: answer.decision };
    });
  }

  /** The oldest command approved for the worker's own workspace, started now. From here on it may have run. */
  start(token: string, bootId: string, startId: string): Promise<{ command: WorkspaceCommandRun | null }> {
    return withSystemTx(this.requests.pool, async tx => {
      const workspace = await this.requests.worker(tx, token, bootId, true);
      if (workspace.state !== "running" || workspace.archived_at) return { command: null };
      const { rows } = await tx.query<{ workspace_id: string; request_id: string; started: boolean }>(`SELECT workspace_id,request_id,started_at IS NOT NULL AS started
        FROM local_command_requests WHERE target_workspace_id=$1 AND phase='claimed' AND (started_at IS NULL OR start_id=$2 AND target_boot_id=$3)
        ORDER BY started_at NULLS LAST,claimed_at LIMIT 8`, [workspace.id, startId, bootId]);
      for (const next of rows) {
        const row = await this.requests.settle(tx, await this.requests.row(tx, next.workspace_id, next.request_id, true)), input = this.input(row);
        if (row.phase !== "claimed" || !input) continue;
        if (commandDigest(row as never, input) !== row.approved_digest) {
          await this.requests.finish(tx, row, { outcome: "failed", error: "workspace_not_started", mac: row.target_name! });
          continue;
        }
        if (!row.started_at) {
          await tx.query(`UPDATE local_command_requests SET started_at=clock_timestamp(),start_id=$3,target_boot_id=$4,
            run_deadline=clock_timestamp()+(timeout_ms+$5)*interval '1 millisecond',updated_at=clock_timestamp() WHERE workspace_id=$1 AND request_id=$2`,
          [row.workspace_id, row.request_id, startId, bootId, REPORT_MS]);
          await tx.query("UPDATE cloud_v2_workspaces SET active_at=clock_timestamp() WHERE id=$1", [workspace.id]);
        }
        return { command: { workspaceId: row.workspace_id, requestId: row.request_id, command: input.command, cwd: workspaceCommandFolder(row, input.cwd), timeoutMs: row.timeout_ms } };
      }
      return { command: null };
    });
  }

  private async mine(tx: Tx, token: string, bootId: string, workspaceId: string, requestId: string, lock: boolean): Promise<LocalRequestRow> {
    const worker = await this.requests.worker(tx, token, bootId), row = await this.requests.row(tx, workspaceId, requestId, lock);
    if (row.target_workspace_id !== worker.id || row.target_boot_id !== bootId) throw notFound();
    return row;
  }
  running(token: string, bootId: string, workspaceId: string, requestId: string): Promise<{ running: boolean }> {
    return withSystemTx(this.requests.pool, async tx => ({ running: !terminalOutcome(await this.mine(tx, token, bootId, workspaceId, requestId, false)) }), { consistentRead: true });
  }
  result(token: string, bootId: string, workspaceId: string, requestId: string, value: z.infer<typeof LocalMacResultSchema>): Promise<void> {
    return withSystemTx(this.requests.pool, async tx => {
      const row = await this.requests.settle(tx, await this.mine(tx, token, bootId, workspaceId, requestId, true));
      if (row.phase !== "terminal") await this.requests.finish(tx, row, { ...value, mac: row.target_name! }, value);
      else if (row.result_hash && !row.result_hash.equals(localResultDigest(value))) throw new HttpError(409, "local_command_conflict", "This command already has another result");
    });
  }
}
