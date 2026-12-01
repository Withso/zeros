import type { Tx } from "../../db.js";

/** The same idle window as the worker's terminal keep-awake period. */
export const backgroundTurnBeforeDeadlineSql = (opening: string) => `${opening}.terminal_at > clock_timestamp() - interval '2 hours'`;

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
  AND (${next}.payload->>'permissionMode' IS NULL
    OR ${next}.payload->>'permissionMode'=coalesce(${opening}.payload->>'permissionMode','bypass'))
)`;

export const backgroundTurnCurrentSql = (context: string, opening: string) => `(
  ${backgroundTurnBeforeDeadlineSql(opening)}
  AND NOT EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox waiting
    WHERE waiting.workspace_id=${context}.workspace_id AND waiting.chat_id=${context}.chat_id
      AND waiting.epoch=${context}.chat_epoch AND waiting.access_epoch=${context}.access_epoch
      AND waiting.state IN ('queued','inboxed') AND NOT waiting.cancel_requested
      AND ${reusableBackgroundPromptSql(context, opening, "waiting")} IS NOT TRUE)
)`;

/** Both lease renewals and authority polls revoke the same completed turns. */
export async function revokeStaleBackgroundTurns(tx: Tx, tokenHash: Buffer, bootId: string, ids: readonly string[]) {
  await tx.query(`WITH candidates AS MATERIALIZED (
    SELECT c.id FROM cloud_v2_workspaces w JOIN cloud_v2_execution_contexts c ON c.workspace_id=w.id
    JOIN cloud_v2_prompt_chats chat ON chat.workspace_id=c.workspace_id AND chat.chat_id=c.chat_id AND chat.active_context_id=c.id
    JOIN cloud_v2_prompt_outbox p ON p.workspace_id=c.workspace_id AND p.user_message_id=c.user_message_id
    WHERE w.worker_token_hash=$1 AND w.worker_boot_id=$2::uuid AND c.worker_boot_id=$2::uuid AND c.id=ANY($3::uuid[])
      AND c.kind='turn' AND c.state='active' AND p.state='completed' AND p.execution_context_id=c.id
      AND ${backgroundTurnCurrentSql("c", "p")} IS NOT TRUE
    ORDER BY c.id FOR UPDATE OF c)
    UPDATE cloud_v2_execution_contexts c SET state='revoked',reason='actor_changed',revoked_at=clock_timestamp()
    FROM candidates WHERE c.id=candidates.id`, [tokenHash, bootId, ids]);
}
