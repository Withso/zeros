import type { Tx } from "../../db.js";
import type { CloudV2PromptState } from "../prompt-contract.js";

/** A follow-up that its turn did not take leaves it and waits like any other message, for this process or the next.
 * `deliveryId` renames its delivery, so that a begin still on its way under the old one is refused. A turn that somebody
 * else pays for outlives its sender's access, and so did a follow-up linked to it: waiting again, it ends like the rest
 * of that person's messages, also when they are back by now. */
export async function returnSteer(tx: Tx, workspaceId: string, userMessageId: string, deliveryId?: string): Promise<CloudV2PromptState> {
  const { state } = (await tx.query<{ state: CloudV2PromptState }>(`UPDATE cloud_v2_prompt_outbox p SET
      state=CASE WHEN ended THEN 'cancelled' ELSE 'inboxed' END,cancel_requested=ended,terminal_at=CASE WHEN ended THEN clock_timestamp() END,
      payload=CASE WHEN NOT ended THEN payload END,payload_bytes=CASE WHEN ended THEN 0 ELSE payload_bytes END,
      delivery_id=coalesce($3,delivery_id),dispatch_id=NULL,execution_context_id=NULL,execution_parent_context_id=NULL,begun_at=NULL,updated_at=clock_timestamp()
    FROM (SELECT EXISTS(SELECT 1 FROM cloud_v2_prompt_outbox linked JOIN cloud_v2_execution_contexts c ON c.id=linked.execution_context_id
      WHERE linked.workspace_id=$1 AND linked.user_message_id=$2 AND c.sender_ended_at IS NOT NULL) AS ended) sender
    WHERE p.workspace_id=$1 AND p.user_message_id=$2 RETURNING p.state`, [workspaceId, userMessageId, deliveryId ?? null])).rows[0]!;
  if (state === "cancelled") await tx.query("SELECT pg_notify('zeros_cloud_v2_prompts',$1)", [workspaceId]);
  return state;
}
