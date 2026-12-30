// Durable sends use HTTPS even without the live bridge; keep the Zod 3 mirror in cloud/prompt-contract.ts in sync.
import { z } from "zod";
import { CloudAgentProviderSchema } from "./agent-providers";
import { CloudRecoveryHintSchema } from "./cloud-recovery-quiesce";

export const CLOUD_V2_MAX_PROMPT_BYTES = 8 * 1024 * 1024;
export const CLOUD_V2_PROMPT_POLL_MS = 25_000;
export const CLOUD_V2_PROMPT_PUSH_POLL_MS = 60_000;
export const CLOUD_PROMPT_ACTIVITY_FEATURE = "prompt-activity-v1";
/** A begin also acknowledges its delivery (no separate ack), once a pull reply offers it with `beginAcks`. */
export const CLOUD_PROMPT_BEGIN_ACK_FEATURE = "prompt-begin-ack-v1";
/** Accepts `senderName` on a delivery and prefixes the agent-facing prompt with it. */
export const CLOUD_PROMPT_SENDER_NAME_FEATURE = "prompt-sender-name-v1";
/** Byte-bearing HTTP attachment courier. The VM materializes it as an ordinary
 * file reference before provider dispatch; it is never a provider resource. */
export function cloudPromptAttachmentFile(uri: string): { id: string; name: string; path: string } {
  const match = /^zeros-attachment:\/\/([a-zA-Z0-9_-]{1,128})\/([^/?#]+)$/.exec(uri);
  let name = "";
  try { name = match ? decodeURIComponent(match[2]!) : ""; } catch { /* refused below */ }
  if (!match || !name || name === "." || name === ".." || /[/\\\u0000-\u001f\u007f]/.test(name) || new TextEncoder().encode(name).length > 255)
    throw new Error("Invalid cloud attachment name.");
  return { id: match[1]!, name, path: `.context/local/attachments/${match[1]}/${name}` };
}
export const CloudV2PromptIdSchema = z.string().min(1).max(256).regex(/^(?!cloud:)[^\u0000-\u001f]+$/);
export const CloudV2PromptCounterSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine(value => /^[0-9]+$/.test(value) && BigInt(value) < 9223372036854775807n);
const text = z.string().max(CLOUD_V2_MAX_PROMPT_BYTES);
const annotations = z.object({ audience: z.array(z.enum(["user", "assistant"])).max(2).optional(),
  lastModified: z.string().max(128).optional(), priority: z.number().min(0).max(1).optional() }).strict().optional();
const content = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text, annotations }).strict(),
  z.object({ type: z.literal("image"), data: text, mimeType: z.string().max(128), uri: text.optional(), annotations }).strict(),
  z.object({ type: z.literal("audio"), data: text, mimeType: z.string().max(128), annotations }).strict(),
  z.object({ type: z.literal("resource_link"), uri: text, name: z.string().max(1024), description: text.optional(),
    mimeType: z.string().max(128).optional(), size: z.number().nonnegative().optional(), title: z.string().max(1024).optional(), annotations }).strict(),
  z.object({ type: z.literal("resource"), resource: z.union([
    z.object({ uri: text, text, mimeType: z.string().max(128).optional() }).strict(),
    z.object({ uri: text, blob: text, mimeType: z.string().max(128).optional() }).strict(),
  ]), annotations }).strict(),
]);
const attachment = z.object({ name: z.string().max(1024), mimeType: z.string().max(128), kind: z.enum(["image", "text", "file"]),
  delivery: z.literal("reference").optional(), size: z.number().nonnegative().optional(), thumbnailUri: text.optional(),
  diskPath: z.string().max(2048).optional(), attachmentId: z.string().max(256).optional() }).strict();
const attachmentGroup = z.object({ id: z.string().min(1).max(160), name: z.string().min(1).max(512) }).strict().optional();
export const CLOUD_PLAN_REVIEW_FEATURE = "plan-review-v1";
export const CLOUD_ANSWER_RECEIPTS_FEATURE = "answer-receipts-v1";
export const CLOUD_PROMPT_SPEED_FEATURE = "prompt-speed-v1";
export const CloudV2PromptSchema = z.object({
  chatId: CloudV2PromptIdSchema, userMessageId: CloudV2PromptIdSchema,
  agentId: CloudAgentProviderSchema, model: z.string().max(256).optional(), effort: z.string().max(64).optional(),
  speed: z.enum(["off", "fast"]).optional(), mode: z.enum(["prompt", "steer"]).optional(),
  permissionMode: z.enum(["plan", "bypass"]).optional(),
  planReview: z.object({ id: z.string().uuid(), decision: z.enum(["approve", "reject"]) }).strict().optional(),
  prompt: z.array(content).min(1).max(256), startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  bubble: z.object({ retryText: text.optional(), displayText: text.optional(), autoAction: z.string().max(256).optional(),
    attachments: z.array(attachment).max(100).optional(), segments: z.array(z.discriminatedUnion("type", [
      z.object({ type: z.literal("text"), text }).strict(),
      z.object({ type: z.literal("mention"), label: z.string().max(1024), path: z.string().max(2048), kind: z.enum(["file", "folder", "selection"]) }).strict(),
      attachment.extend({ type: z.literal("attachment"), group: attachmentGroup }).strict(),
    ])).max(512).optional(),
  }).strict().optional(),
}).strict();
export type CloudV2Prompt = z.infer<typeof CloudV2PromptSchema>;
/** `?lastStop=` on a message that the app sends by itself: the workspace's `personStoppedAt` when that was planned, or "none".
 * 409 workspace_stopped when a person has stopped the workspace since, from any device. */
export const CloudV2PromptLastStopSchema = z.union([z.literal("none"), z.string().datetime()]).optional();
export const CloudV2PromptReceiptSchema = z.object({
  workspaceId: z.string().uuid(), chatId: CloudV2PromptIdSchema, userMessageId: CloudV2PromptIdSchema,
  sequence: CloudV2PromptCounterSchema, epoch: CloudV2PromptCounterSchema, acceptedAt: z.string().datetime(),
  workspaceState: z.enum(["creating", "running", "stopping", "stopped", "starting", "deleting", "deleted", "failed"]),
}).strict();
export type CloudV2PromptReceipt = z.infer<typeof CloudV2PromptReceiptSchema>;
export const CloudV2PromptStateSchema = z.enum(["queued", "inboxed", "dispatching", "accepted", "completed", "failed", "cancelled", "interrupted"]);
export type CloudV2PromptState = z.infer<typeof CloudV2PromptStateSchema>;
/** X-Zeros-Client-Features opt-in for `startFailed`, so released strict decoders never receive it. */
export const CLOUD_PROMPT_START_FAILED_FEATURE = "prompt-start-failed-v1";
/** X-Zeros-Client-Features opt-in for `cancelCause`. A reader decodes only these values, so a new cause needs a new feature. */
export const CLOUD_PROMPT_CANCEL_CAUSE_FEATURE = "prompt-cancel-cause-v1";
export const CLOUD_PROMPT_TAKE_BACK_FEATURE = "prompt-take-back-v1";
/** Opt-in for stoppedByUserId. Null unless a current member is known to have stopped this message. */
export const CLOUD_PROMPT_STOPPER_FEATURE = "prompt-stopper-v1";
/** What asked to cancel a message: a person's Stop, or the control plane's stop of a silent worker or an idle workspace. */
export const CloudV2PromptCancelCauseSchema = z.enum(["user", "worker_silent", "idle_stop"]);
export type CloudV2PromptCancelCause = z.infer<typeof CloudV2PromptCancelCauseSchema>;
/** X-Zeros-Client-Features opt-in for `begun`, so released strict decoders never receive it. */
export const CLOUD_PROMPT_BEGUN_FEATURE = "prompt-begun-v1";
export const CLOUD_MODEL_OVERLOAD_FEATURE = "model-overload-v1";
/** On an individual failed outcome only. Older control planes reject extra body fields. */
export const MODEL_OVERLOADED_HEADER = "x-zeros-model-overloaded";
export const BOT_FAILURE_REASON_HEADER = "x-zeros-bot-failure-reason";
/** startFailed: cancelled because the workspace failed to start, not by a Stop. cancelCause: a cancelled message's
 * recorded cause; absent when none was recorded, which reads as a Stop. begun: a failed message whose turn began, so
 * an agent ran it; absent for one refused before any agent ran (never delivered). */
export const CloudV2PromptStatusSchema = z.object({ receipt: CloudV2PromptReceiptSchema, state: CloudV2PromptStateSchema,
  payload: CloudV2PromptSchema.nullable(), cancelRequested: z.boolean(), startFailed: z.literal(true).optional(),
  cancelCause: CloudV2PromptCancelCauseSchema.optional(), begun: z.literal(true).optional(), modelOverloaded: z.literal(true).optional(),
  takeBack: z.enum(["available", "withdrawn"]).optional(),
  stoppedByUserId: z.string().uuid().nullable().optional() }).strict();
export type CloudV2PromptStatus = z.infer<typeof CloudV2PromptStatusSchema>;

/** Live prompt receipt status on the app bridge. The relay selects the subprotocol below, which keeps explicit-wake
 * semantics, only when it sends these frames; an older relay never selects it. The desktop accepts either frame type
 * only on a socket that negotiated it, and the relay drops a worker frame of either type. A frame names identifiers and
 * status only, never message content. */
export const CLOUD_PROMPT_RECEIPTS_FEATURE = "prompt-receipts-v1";
export const CLOUD_PROMPT_RECEIPTS_PROTOCOL = "zeros.cloud.v2.explicit-wake.prompt-receipts-v1";
/** One transaction's change to one conversation's queue revision. Status fields name the receipt it changed; a frame
 * without them only advances the revision (or the conversation's epoch). */
export const CloudPromptReceiptFrameSchema = z.union([
  z.object({ type: z.literal("CLOUD_PROMPT_RECEIPT"), chatId: CloudV2PromptIdSchema,
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), epoch: CloudV2PromptCounterSchema,
    userMessageId: CloudV2PromptIdSchema, sequence: CloudV2PromptCounterSchema, state: CloudV2PromptStateSchema,
    cancelRequested: z.boolean() }).strict(),
  z.object({ type: z.literal("CLOUD_PROMPT_RECEIPT"), chatId: CloudV2PromptIdSchema,
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), epoch: CloudV2PromptCounterSchema }).strict(),
]);
export type CloudPromptReceiptFrame = z.infer<typeof CloudPromptReceiptFrameSchema>;
/** live: frames flow on this socket. resync: notices may have been lost; read once. paused: no frames until resync. */
export const CloudPromptReceiptStreamFrameSchema = z.object({ type: z.literal("CLOUD_PROMPT_RECEIPTS"),
  state: z.enum(["live", "resync", "paused"]) }).strict();
export type CloudPromptReceiptStreamFrame = z.infer<typeof CloudPromptReceiptStreamFrameSchema>;
export const CloudV2PromptStopSchema = z.object({ chatId: CloudV2PromptIdSchema, throughEpoch: CloudV2PromptCounterSchema }).strict();
export const CloudV2PromptStopReplySchema = z.object({ chatId: CloudV2PromptIdSchema, epoch: CloudV2PromptCounterSchema }).strict();
/** Only the person-facing Stop accepts a target. Worker stops and acknowledgements stay strict. */
export const CLOUD_PROMPT_STOP_TARGET_FEATURE = "prompt-stop-target-v1";
export const CloudV2TargetedStopSchema = CloudV2PromptStopSchema.extend({
  expectedSequence: CloudV2PromptCounterSchema.refine(value => value !== "0"),
  expectedUserMessageId: CloudV2PromptIdSchema,
});
export const CloudV2TargetedStopReplySchema = CloudV2PromptStopReplySchema.extend({
  result: z.enum(["stopped", "already_finished", "newer_turn"]),
});
export type CloudV2TargetedStopReply = z.infer<typeof CloudV2TargetedStopReplySchema>;
export const CloudV2PromptPullSchema = z.object({ waitMs: z.number().int().min(0).max(CLOUD_V2_PROMPT_PUSH_POLL_MS),
  held: z.array(CloudV2PromptIdSchema).max(128).optional() }).strict();
/** A chat name chosen through the Zeros API: 1..120 characters once trimmed,
 * no control characters. Outside the payload, so its hash stays unchanged. */
export const CloudV2SessionNameSchema = z.string().max(1024)
  .refine(value => { const trimmed = value.trim(); return trimmed.length >= 1 && trimmed.length <= 120 && !/\p{Cc}/u.test(value); });
/** `sessionName` is sent only to workers advertising session-name-v1. */
export const CloudV2PromptDeliverySchema = z.object({ receipt: CloudV2PromptReceiptSchema, payload: CloudV2PromptSchema, deliveryId: z.string().uuid(),
  sessionName: CloudV2SessionNameSchema.optional(),
  personActivity: z.literal(false).optional(),
  /** Team sharing slice B, activated workspaces only: who sent it (the actor is chosen later, at begin). */
  senderUserId: z.string().uuid().optional(),
  /** Activated workspaces only, sent only to workers advertising prompt-sender-name-v1: the sender's name, which the
   * worker tells the agent before the message. Never shown in the bubble. */
  senderName: z.string().min(1).max(200).optional() }).strict();
export type CloudV2PromptDelivery = z.infer<typeof CloudV2PromptDeliverySchema>;
/** chat-edit-v1: a control-plane rename or archive of an existing chat. A
 * worker applies it once per version and acknowledges it in history. */
export const CloudV2ChatEditSchema = z.object({ chatId: z.string().min(1).max(256), version: CloudV2PromptCounterSchema,
  title: CloudV2SessionNameSchema.optional(), archived: z.boolean().optional() }).strict();
export type CloudV2ChatEdit = z.infer<typeof CloudV2ChatEditSchema>;
export const CloudV2ChatEditAckSchema = z.object({ chatId: z.string().min(1).max(256), version: CloudV2PromptCounterSchema }).strict();
export const CloudV2PromptPullReplySchema = z.object({ prompts: z.array(CloudV2PromptDeliverySchema).max(16), stops: z.array(CloudV2PromptStopReplySchema).max(128),
  chatEdits: z.array(CloudV2ChatEditSchema).max(128).optional(),
  /** recovery-quiesce-v1: sent only to a worker that advertised it, with no prompts. */
  recovery: CloudRecoveryHintSchema.optional(),
  /** prompt-begin-ack-v1: sent only to a worker that advertised it; that worker may begin these deliveries without an ack. */
  beginAcks: z.literal(true).optional(),
  /** workspace-commands-v1: a command approved for this workspace waits to start. */
  commands: z.literal(true).optional() }).strict();
export type CloudV2PromptPullReply = z.infer<typeof CloudV2PromptPullReplySchema>;
const promptDelivery = z.object({ userMessageId: CloudV2PromptIdSchema, deliveryId: z.string().uuid() }).strict();
/** declinedDispatchId: this steer's running turn did not take it, so the message waits in the worker's inbox again. An
 * "inboxed" answer to it also makes that id the message's deliveryId, and the declined dispatch is refused from then on. */
export const CloudV2PromptAckSchema = promptDelivery.extend({ declinedDispatchId: z.string().uuid().optional() });
export const CloudV2PromptBeginSchema = promptDelivery.extend({ dispatchId: z.string().uuid() });
export const CloudV2PromptOutcomeSchema = z.object({ userMessageId: CloudV2PromptIdSchema, dispatchId: z.string().uuid().optional(),
  deliveryId: z.string().uuid().optional(), state: z.enum(["accepted", "completed", "failed", "cancelled", "interrupted"]) }).strict()
  .refine(value => !!value.dispatchId || (!!value.deliveryId && value.state !== "accepted"));
