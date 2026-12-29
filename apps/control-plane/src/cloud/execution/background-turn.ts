import { freshAgentProgress } from "../agent-progress.js";
import type { Tx } from "../../db.js";

export const backgroundTurnHasForegroundSql = (context: string) => `EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox running
  WHERE running.workspace_id=${context}.workspace_id AND running.chat_id=${context}.chat_id
    AND running.execution_context_id=${context}.id AND running.state IN ('dispatching','accepted'))`;

// An accepted receipt can lose its terminal outcome. Its absolute ceiling starts
// at acceptance, independently of lease renewals and the background window.
export const acceptedTurnExpiredSql = (context: string, progress = false) => `EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p
  WHERE p.workspace_id=${context}.workspace_id AND p.chat_id=${context}.chat_id
    AND p.execution_context_id=${context}.id AND p.state='accepted'
    AND p.updated_at <= clock_timestamp() - interval '24 hours'
    ${progress ? `AND NOT (p.worker_boot_id=${context}.worker_boot_id AND ${freshAgentProgress.text})` : ""})`;

/** Restart the background context's authority window after each settled turn. */
export const backgroundTurnBeforeDeadlineSql = (context: string, opening: string) => `(
  ${opening}.terminal_at > clock_timestamp() - interval '2 hours' OR EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox finished
    WHERE finished.workspace_id=${context}.workspace_id AND finished.chat_id=${context}.chat_id
      AND finished.execution_parent_context_id=${context}.id AND finished.state IN ('completed','failed','cancelled')
      AND finished.payload->>'mode' IS DISTINCT FROM 'steer' AND finished.terminal_at > clock_timestamp() - interval '2 hours')
)`;

// Compare persisted requests as well as the worker's live driver settings. A
// missing profile (compacted receipt) cannot prove that a waiting turn fits.
export const reusableBackgroundPromptSql = (context: string, opening: string, next: string) => `(
  ${opening}.payload IS NOT NULL AND ${next}.payload IS NOT NULL
  AND ${next}.creator_user_id=${context}.user_id
  AND ${next}.sender_device_id IS NOT DISTINCT FROM ${context}.sender_device_id
  AND ${next}.sender_registration_id IS NOT DISTINCT FROM ${context}.sender_registration_id
  AND ${next}.sender_binding_generation IS NOT DISTINCT FROM ${context}.sender_binding_generation
  AND ${next}.payload->>'agentId'=${context}.agent
  AND ${next}.payload->>'planReview' IS NULL
  AND ${next}.payload->>'model' IS NOT DISTINCT FROM ${opening}.payload->>'model'
  AND ${next}.payload->>'effort' IS NOT DISTINCT FROM ${opening}.payload->>'effort'
  AND (${next}.payload->>'speed' IS NULL OR ${next}.payload->>'speed'=${opening}.payload->>'speed')
  AND (${next}.payload->>'permissionMode' IS NULL
    OR ${next}.payload->>'permissionMode'=coalesce(${opening}.payload->>'permissionMode','bypass'))
)`;

export const backgroundTurnCurrentSql = (context: string, opening: string) => `(
  ${backgroundTurnBeforeDeadlineSql(context, opening)}
  AND NOT EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox waiting
    WHERE waiting.workspace_id=${context}.workspace_id AND waiting.chat_id=${context}.chat_id
      AND waiting.epoch=${context}.chat_epoch AND waiting.access_epoch=${context}.access_epoch
      AND waiting.state IN ('queued','inboxed') AND NOT waiting.cancel_requested
      AND ${reusableBackgroundPromptSql(context, opening, "waiting")} IS NOT TRUE)
)`;

/** Both lease renewals and authority polls enforce the same turn deadlines. */
export async function revokeStaleBackgroundTurns(tx: Tx, tokenHash: Buffer, bootId: string, ids: readonly string[], sharedFollowUps: boolean, progress = false) {
  const expired = acceptedTurnExpiredSql("c", progress);
  const idleAndStale = `p.state='completed' AND p.execution_context_id=c.id
    AND NOT ${backgroundTurnHasForegroundSql("c")} AND ${backgroundTurnCurrentSql("c", "p")} IS NOT TRUE`;
  const stale = sharedFollowUps ? `(${expired} OR (${idleAndStale}))` : expired;
  const candidates = await tx.query<{ id: string }>(`SELECT c.id FROM cloud_v2_workspaces w JOIN cloud_v2_execution_contexts c ON c.workspace_id=w.id
    JOIN cloud_v2_prompt_chats chat ON chat.workspace_id=c.workspace_id AND chat.chat_id=c.chat_id AND chat.active_context_id=c.id
    JOIN cloud_v2_prompt_outbox p ON p.workspace_id=c.workspace_id AND p.user_message_id=c.user_message_id
    WHERE w.worker_token_hash=$1 AND w.worker_boot_id=$2::uuid AND c.worker_boot_id=$2::uuid AND c.id=ANY($3::uuid[])
      AND c.kind='turn' AND c.state='active' AND ${stale}
    ORDER BY c.id FOR UPDATE OF c`, [tokenHash, bootId, ids]);
  if (!candidates.rows.length) return;
  // Begin locks the same context before linking a follow-up. Recheck after any wait on that lock.
  await tx.query(`UPDATE cloud_v2_execution_contexts c SET state='revoked',reason=CASE WHEN ${expired} THEN 'expired' ELSE 'actor_changed' END,revoked_at=clock_timestamp()
    FROM cloud_v2_prompt_outbox p WHERE c.id=ANY($1::uuid[]) AND p.workspace_id=c.workspace_id AND p.user_message_id=c.user_message_id
      AND c.state='active' AND ${stale}`, [candidates.rows.map(candidate => candidate.id)]);
}
