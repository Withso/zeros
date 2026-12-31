import { z } from "zod";
import { CLOUD_PROMPT_TAKE_BACK_FEATURE, CLOUD_PROMPT_BEGUN_FEATURE, CLOUD_PROMPT_CANCEL_CAUSE_FEATURE, CLOUD_PROMPT_START_FAILED_FEATURE, CloudV2PromptCounterSchema, CloudV2PromptIdSchema, CloudV2PromptReceiptSchema, CloudV2PromptStatusSchema,
  CloudV2PromptStopReplySchema, type CloudV2Prompt, type CloudV2PromptReceipt } from "@zeros/protocol/cloud-v2-prompts";
import { cloudAccountRequest } from "./cloud-workspaces";
import { sharingFor } from "./team-sharing-registry";
import { localCommandDevice } from "./local-commands";
import type { CloudWorkspaceTarget } from "./bridge/cloud-workspace-key";
import { refuseRemoteValues } from "./bridge/cloud-runtime-wire";

export const CloudV2PromptPageReplySchema = z.object({ epoch: CloudV2PromptCounterSchema,
  items: z.array(CloudV2PromptStatusSchema).max(100), nextAfter: CloudV2PromptCounterSchema.nullable(),
  /** The conversation's queue revision these rows were read at; absent from older control planes. */
  queueRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() });

export function cloudPromptApi(target: CloudWorkspaceTarget, chatId: string) {
  // A prompt from this Mac makes it the chat's local-command target; a remote
  // identity must never claim that authority.
  refuseRemoteValues(target.workspaceId, chatId);
  const path = `/v1/cloud-v2/workspaces/${z.string().uuid().parse(target.workspaceId)}/prompts`;
  CloudV2PromptIdSchema.parse(chatId);
  const check = (receipt: CloudV2PromptReceipt) => {
    if (receipt.workspaceId !== target.workspaceId || receipt.chatId !== chatId) throw new Error("Cloud receipt changed conversation identity.");
    return receipt;
  };
  return {
    async enqueue(payload: CloudV2Prompt, lastStop?: string | null) {
      if (payload.chatId !== chatId) throw new Error("This message belongs to another conversation.");
      // A message from this Mac makes it the chat's local-command target.
      const device = await localCommandDevice();
      const query = lastStop === undefined ? "" : `?${new URLSearchParams({ lastStop: lastStop ?? "none" })}`;
      const { receipt } = await cloudAccountRequest(`${path}${query}`, z.object({ receipt: CloudV2PromptReceiptSchema }),
        { body: payload, idempotencyKey: payload.userMessageId }, { ...sharingFor(target.workspaceId), ...(device ? { deviceHeaders: device.headers } : {}) });
      if (receipt.userMessageId !== payload.userMessageId) throw new Error("Cloud receipt changed message identity.");
      return check(receipt);
    },
    async list(after: string, includePayload: boolean) {
      const query = new URLSearchParams({ chatId, after: CloudV2PromptCounterSchema.parse(after), includePayload: String(includePayload) });
      const page = await cloudAccountRequest(`${path}?${query}`, CloudV2PromptPageReplySchema, undefined, { ...sharingFor(target.workspaceId), promptRecovery: true,
        clientFeatures: [CLOUD_PROMPT_TAKE_BACK_FEATURE, CLOUD_PROMPT_START_FAILED_FEATURE, CLOUD_PROMPT_CANCEL_CAUSE_FEATURE, CLOUD_PROMPT_BEGUN_FEATURE] });
      for (const row of page.items) check(row.receipt);
      return page;
    },
    async takeBack(userMessageId: string) {
      CloudV2PromptIdSchema.parse(userMessageId);
      const reply = await cloudAccountRequest(`${path}/take-back`, z.object({ takenBack: z.boolean() }),
        { body: { chatId, userMessageId }, idempotencyKey: `take-back:${userMessageId}` }, sharingFor(target.workspaceId));
      return reply.takenBack;
    },
    async stop(throughEpoch: string) {
      const reply = await cloudAccountRequest(`${path}/stop`, CloudV2PromptStopReplySchema,
        { body: { chatId, throughEpoch }, idempotencyKey: `stop:${chatId}:${throughEpoch}` }, sharingFor(target.workspaceId));
      if (reply.chatId !== chatId) throw new Error("Cloud Stop changed conversation identity.");
      return reply;
    },
  };
}
