import type { Tx } from "../db.js";
import { HttpError } from "../authz.js";
import { cloudV2RecoverableFailure } from "./failure-retry.js";
import type { BotLifecycle, CloudBot } from "./bots.js";

export type Binding = { workspace: string; chat: string };
export type BotState = {
  revision: number; lifecycle: BotLifecycle; restore_paused: boolean; advance_after: string | null;
  parent_workspace_id: string | null; parent_chat_id: string | null;
};
export type Parent = Binding & { switching: boolean; state: string; boot: string | null; archived: boolean; recovery: "replace" | "restart" | null };
export function waitingForProviderSwitch(parent: Pick<Parent, "state" | "switching"> | undefined): boolean {
  return !!parent?.switching && !["stopped", "failed", "deleted"].includes(parent.state);
}

export type Latest = { id: string; ordinal: number; state: string | null; answered: boolean; cancelled: boolean; epoch: string; boot: string | null };
export const busy = (turn: Latest | undefined) => !!turn && !turn.cancelled &&
  (!turn.state || !["completed", "failed", "cancelled", "interrupted"].includes(turn.state));
export const revisionConflict = () => new HttpError(409, "bot_revision_conflict", "This Bot changed. Reload it before continuing.");
export const inactive = () => new HttpError(409, "bot_inactive", "Resume or restore this Bot before sending.");
export const missingParent = () => new HttpError(409, "bot_parent_unavailable", "Recover the Bot's machine before sending.");

// Older profiles bind the workspace through their first turn. A replacement
// can have its own binding before the owner sends a message to the new chat.
export async function binding(tx: Tx, id: string, state: BotState): Promise<Binding | undefined> {
  if (state.parent_workspace_id && state.parent_chat_id) return { workspace: state.parent_workspace_id, chat: state.parent_chat_id };
  return (await tx.query<Binding>("SELECT workspace_id AS workspace,chat_id AS chat FROM cloud_v2_bot_turns WHERE bot_id=$1 AND ordinal=1", [id])).rows[0];
}

type Machine = Parameters<typeof cloudV2RecoverableFailure>[0];

function recovery(lifecycle: BotLifecycle, row: Machine | undefined): Parent["recovery"] {
  if (lifecycle !== "active") return null;
  if (!row || row.state === "deleted" || (row.state === "failed" && row.error_code === "sandbox_missing") ||
      (["failed", "deleting"].includes(row.state) && !row.running_at && !row.checkpoint_object)) return "replace";
  return cloudV2RecoverableFailure(row) ? "restart" : null;
}

// History only reads the machine. Mutations recheck the same binding and
// recovery eligibility under the workspace lock before acting.
export async function parentMachine(tx: Tx, bot: CloudBot, state: BotState, mode: "read" | "lock"): Promise<Parent | undefined> {
  const target = await binding(tx, bot.id, state);
  if (!target) return;
  const row = (await tx.query<Machine & { boot: string | null; archived: boolean; switching: boolean; matches: boolean }>(
    `SELECT state,worker_boot_id AS boot,archived_at IS NOT NULL AS archived,error_code,running_at,stopped_at,boat_sandbox_id,checkpoint_object,
      bot_parent ? 'nextAgent' AS switching,
      (org_id=$2 AND creator_user_id=$3 AND private_owner_user_id=$3 AND execution_mode<>'active'
        AND bot_parent->>'id'=$4 AND bot_parent->>'chatId'=$5 AND coalesce(bot_parent->>'nextAgent',bot_parent->>'agent')=$6
        AND project_id IS NOT DISTINCT FROM $7::uuid
        AND coalesce(bot_parent @> '{"projectless":true}', false)=($7::uuid IS NULL)) AS matches FROM cloud_v2_workspaces WHERE id=$1 ${mode === "lock" ? "FOR UPDATE" : ""}`,
  [target.workspace, bot.organizationId, bot.ownerUserId, bot.id, target.chat, bot.agent, bot.projectId])).rows[0];
  if (row && !row.matches) throw new HttpError(409, "bot_binding_changed", "The Bot's machine binding is no longer valid.");
  return { ...target, switching: row?.switching ?? false, state: row?.state ?? "deleted", boot: row?.boot ?? null,
    archived: row?.archived ?? false, recovery: row?.switching ? null : recovery(state.lifecycle, row) };
}

// Lock order matches reply publication: Bot, workspace, then prompt/chat.
export async function parentState(tx: Tx, bot: CloudBot, state: BotState) {
  const parent = await parentMachine(tx, bot, state, "lock");
  if (!parent) return {};
  const turn = (await tx.query<Latest>(`SELECT t.id,t.ordinal,t.reply IS NOT NULL AS answered,p.state,
    coalesce(p.cancel_requested,false) AS cancelled,p.epoch::text,p.worker_boot_id AS boot
    FROM cloud_v2_bot_turns t LEFT JOIN cloud_v2_prompt_outbox p
      ON p.workspace_id=t.workspace_id AND p.chat_id=t.chat_id::text AND p.user_message_id=t.id::text
    WHERE t.bot_id=$1 AND t.workspace_id=$2 AND t.chat_id=$3 ORDER BY t.ordinal DESC LIMIT 1`,
  [bot.id, parent.workspace, parent.chat])).rows[0];
  return { parent, turn };
}
