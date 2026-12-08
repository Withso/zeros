// The desktop's parser for account-stream-v1. The control plane keeps its own schema in
// apps/control-plane/src/cloud/account-stream-contract.ts; account-stream-contract-parity.test.ts proves they agree.
import { z } from "zod";
import { CloudPromptReceiptFrameSchema } from "./cloud-v2-prompts";
import { CloudV2HistoryStateSchema } from "./cloud-v2-relay";

/** account-stream-v1: one WebSocket per signed-in device carrying change notices, never content. */
export const ACCOUNT_STREAM_FEATURE = "account-stream-v1";
export const ACCOUNT_STREAM_PATH = "/v2/cloud/account-stream";
export const ACCOUNT_STREAM_PROTOCOL = "zeros.cloud.v2.account-stream.v1";
/** The server's bounds a client must respect: ids per request, and workspaces one stream follows. */
export const ACCOUNT_STREAM_IDS_PER_REQUEST = 256;
export const ACCOUNT_STREAM_WORKSPACES_PER_CONNECTION = 512;
/** delta-v1: content for watched chats, offered in `ready.features`. Send `watch` only after it is advertised. */
export const ACCOUNT_STREAM_DELTA_FEATURE = "delta-v1";
export const ACCOUNT_STREAM_WATCHES_PER_CONNECTION = 2;
/** live-v1: each chat's turn state, offered in `ready.features`. Keep the highest `revision` applied per chat. */
export const ACCOUNT_STREAM_LIVE_FEATURE = "live-v1";
/** renew-v1: an `expiring` frame asks for a fresh access token before `closesAt`; send `renew` only after it is advertised. */
export const ACCOUNT_STREAM_RENEW_FEATURE = "renew-v1";
/** reauth-v1: answer `expiring` with `reauthenticate` (preferred over `renew`); send it only after it is advertised.
 * A refusal closes ACCOUNT_STREAM_REAUTH_REFUSED_CODE: refresh the token and reconnect. */
export const ACCOUNT_STREAM_REAUTH_FEATURE = "reauth-v1";
export const ACCOUNT_STREAM_REAUTH_REFUSED_CODE = 4004;
/** topics-v1: the server-sent event streams as topics on this socket; send `topic.*` only after it is advertised. A
 * topic that ends `unavailable` is read from its own route instead. Topic `ready`, events and data are the route's. */
export const ACCOUNT_STREAM_TOPICS_FEATURE = "topics-v1";
export const ACCOUNT_STREAM_TOPIC_NAMES = ["security", "device"] as const;
export type AccountStreamTopicName = typeof ACCOUNT_STREAM_TOPIC_NAMES[number];
export const ACCOUNT_STREAM_TOPIC_ENDS = ["unavailable", "signals_unhealthy", "revoked", "unsubscribed"] as const;

const uuid = z.string().uuid();
const requestId = z.string().min(1).max(64);
const workspaces = z.array(uuid).min(1).max(ACCOUNT_STREAM_IDS_PER_REQUEST);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const chatId = z.string().min(1).max(256);

export const AccountStreamTopicRequestSchema = z.discriminatedUnion("topic", [
  z.object({ topic: z.literal("security"), afterOffset: revision.optional() }).strict(),
  z.object({ topic: z.literal("device"), device: z.object({ deviceId: uuid, registrationId: uuid, instanceId: uuid }).strict(),
    options: z.object({ syncWanted: z.boolean(), syncHints: z.boolean(), heldHeartbeat: z.boolean(), notifyTurnKey: z.boolean() })
      .partial().strict().optional() }).strict(),
]);
export type AccountStreamTopicRequest = z.infer<typeof AccountStreamTopicRequestSchema>;

export const AccountStreamClientFrameSchema = z.discriminatedUnion("type", [
  /** `live` (live-v1): this socket wants live states, in this and later baselines and as `live` frames. */
  z.object({ type: z.literal("subscribe"), id: requestId, workspaces, live: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal("unsubscribe"), id: requestId, workspaces }).strict(),
  /** `revision`: the history revision the client stores. Watching a watched chat updates it. */
  z.object({ type: z.literal("watch"), id: requestId, workspaceId: uuid, chatId, revision }).strict(),
  z.object({ type: z.literal("unwatch"), id: requestId, workspaceId: uuid, chatId }).strict(),
  /** renew-v1: the same account's fresh access token for this socket's session. Never logged. */
  z.object({ type: z.literal("renew"), id: requestId, token: z.string().min(1).max(16_384).regex(/^[\x21-\x7e]+$/) }).strict(),
  /** reauth-v1: the same account's fresh access token for this socket's session. Never logged. */
  z.object({ type: z.literal("reauthenticate"), id: requestId, token: z.string().min(1).max(16_384).regex(/^[\x21-\x7e]+$/) }).strict(),
  /** topics-v1: each topic at most once. */
  z.object({ type: z.literal("topic.subscribe"), id: requestId, topics: z.array(AccountStreamTopicRequestSchema).min(1).max(ACCOUNT_STREAM_TOPIC_NAMES.length)
    .refine(topics => new Set(topics.map(entry => entry.topic)).size === topics.length, "Duplicate account-stream topic") }).strict(),
  z.object({ type: z.literal("topic.unsubscribe"), id: requestId, topic: z.enum(ACCOUNT_STREAM_TOPIC_NAMES) }).strict(),
]);
export type AccountStreamClientFrame = z.infer<typeof AccountStreamClientFrameSchema>;

/** live-v1: the chat's own live revision, its state, and the turn behind it. Identifiers, agent and model only. */
export const ACCOUNT_STREAM_LIVE_STATES = ["idle", "queued", "working", "waiting", "stopping", "failed"] as const;
const LiveSchema = z.object({ revision: revision.min(1), state: z.enum(ACCOUNT_STREAM_LIVE_STATES),
  turn: z.object({ startedAt: revision.optional(), agentId: z.string().min(1).max(64).optional(), model: z.string().max(256).optional(),
    userId: uuid.optional(), reason: z.enum(["failed", "interrupted", "start_failed"]).optional() }).optional() });
export type AccountStreamLive = z.infer<typeof LiveSchema>;
/** `queueRevision` is null where the person may read the chat's history but not its prompt receipts. `live` (live-v1):
 * named for a chat that is not idle; absent means idle. A notice may follow from before the answer; later ones follow it. */
export const AccountStreamChatRevisionSchema = z.object({ chatId: z.string().min(1).max(256), revision,
  queueRevision: revision.nullable(), live: LiveSchema.optional() });
export type AccountStreamChatRevision = z.infer<typeof AccountStreamChatRevisionSchema>;

// The relay's receipt frame with its unknown keys dropped. The revision-only form refuses the full form's fields, so a
// full receipt with a wrong field is invalid rather than read as revision-only.
const [FullReceipt, RevisionReceipt] = CloudPromptReceiptFrameSchema.options;
const absent = z.never().optional();
// Sender IDs are message IDs, any text a stored row holds. A record schema copies keys by assignment, which drops
// `__proto__`, so the parsed object is kept as JSON.parse made it.
const SendersSchema = z.custom<Record<string, unknown>>(value => !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(key => key.length >= 1 && key.length <= 256), "Invalid account-stream senders");
/** The `messages.since` reply, verbatim. Apply it only where the stored revision equals `fromRevision`. Rows accept
 * what a stored history row may hold (the control plane's CloudV2MessageRowSchema), an empty `kind` included. */
const DeltaSchema = z.object({ resync: z.literal(false), fromRevision: revision, revision, messageCount: revision,
  rows: z.array(z.object({ index: revision, msgId: chatId, kind: z.string().max(64), payload: z.string(), createdAt: revision })).max(500),
  historyState: CloudV2HistoryStateSchema.optional(), senders: SendersSchema.optional() })
  .refine(delta => delta.fromRevision < delta.revision, "Invalid account-stream delta");
const ReceiptFrameSchema = z.union([z.object(FullReceipt.shape),
  z.object({ ...RevisionReceipt.shape, userMessageId: absent, sequence: absent, state: absent, cancelRequested: absent })]);

/** Server frames are read leniently, so the server may add to them without breaking released clients: a frame type
 * this client does not know is ignored (`parseAccountStreamServerFrame`), and a field it does not know, at any level, is
 * dropped. What the client sends stays strict. */
export const AccountStreamServerFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), state: z.enum(["live", "paused"]), limits: z.record(z.string(), z.number()),
    features: z.array(z.string()).optional() }),
  /** `history` and `receipts`: the grants the answer read. With `chats` not null, a chat it does not name has
   * revision 0 and, where `receipts`, queue revision 0. A narrower grant later is announced by `resync`. */
  z.object({ type: z.literal("subscribed"), id: requestId,
    workspaces: z.array(z.object({ workspaceId: uuid, history: z.boolean(), receipts: z.boolean(),
      chats: z.array(AccountStreamChatRevisionSchema).nullable() })),
    refused: z.array(uuid), more: z.boolean() }),
  z.object({ type: z.literal("unsubscribed"), id: requestId }),
  /** resync: the stream follows nothing from here; subscribe again. A subscribe it overtook is answered empty. */
  z.object({ type: z.literal("state"), state: z.enum(["live", "paused", "resync"]) }),
  z.object({ type: z.literal("messages"), workspaceId: uuid, chatId: z.string().min(1).max(256), revision }),
  z.object({ type: z.literal("receipt"), workspaceId: uuid, frame: ReceiptFrameSchema }),
  z.object({ type: z.literal("removed"), workspaceId: uuid }),
  z.object({ type: z.literal("watched"), id: requestId, workspaceId: uuid, chatId, state: z.enum(["on", "refused"]) }),
  z.object({ type: z.literal("unwatched"), id: requestId }),
  /** In place of the `messages` notice for a watched chat, never both: each change arrives as exactly one frame.
   * `organizationId`: the workspace's organization the server admitted this stream under when it sent the frame. */
  z.object({ type: z.literal("delta"), workspaceId: uuid, chatId, organizationId: uuid, delta: DeltaSchema }),
  /** live-v1: a chat's turn state changed; drop it where the chat's stored live revision is not lower. */
  z.object({ type: z.literal("live"), workspaceId: uuid, chatId, ...LiveSchema.shape }),
  /** renew-v1: the socket closes (4002) at `closesAt`, epoch ms, unless a `renew` is accepted first. */
  z.object({ type: z.literal("expiring"), closesAt: revision }),
  /** renew-v1: the `renew` was accepted; the socket now closes at `closesAt` unless renewed again. */
  z.object({ type: z.literal("renewed"), id: requestId, closesAt: revision }),
  /** reauth-v1: the `reauthenticate` was accepted; the socket now closes at `closesAt` unless reauthenticated again. */
  z.object({ type: z.literal("reauthenticated"), id: requestId, closesAt: revision }),
  /** topics-v1: the topic is open; `ready` is its route's ready data, read by that route's own parser. */
  z.object({ type: z.literal("topic.subscribed"), id: requestId, topic: z.enum(ACCOUNT_STREAM_TOPIC_NAMES), ready: z.record(z.string(), z.unknown()),
    features: z.array(z.string().min(1).max(64)).max(8).optional() }),
  /** topics-v1: one event of the topic's route; `data` is read by that route's own parser. */
  z.object({ type: z.literal("topic.message"), topic: z.enum(ACCOUNT_STREAM_TOPIC_NAMES), event: z.string().min(1).max(64), data: z.unknown(),
    offset: revision.optional() }),
  /** topics-v1: the topic ended; the socket stays open. A code this client does not know reads as `unavailable`. */
  z.object({ type: z.literal("topic.ended"), topic: z.enum(ACCOUNT_STREAM_TOPIC_NAMES), id: requestId.optional(),
    code: z.string().max(64).transform(code => (ACCOUNT_STREAM_TOPIC_ENDS as readonly string[]).includes(code)
      ? code as typeof ACCOUNT_STREAM_TOPIC_ENDS[number] : "unavailable") }),
]);
export type AccountStreamServerFrame = z.infer<typeof AccountStreamServerFrameSchema>;
const KNOWN = new Set(["ready", "subscribed", "unsubscribed", "state", "messages", "receipt", "removed", "watched", "unwatched", "delta", "live",
  "expiring", "renewed", "reauthenticated", "topic.subscribed", "topic.message", "topic.ended"]);

/** `ignored`: a frame type this client does not know. `invalid`: a known type that does not parse, or not JSON. */
export function parseAccountStreamServerFrame(text: string):
  { ok: true; frame: AccountStreamServerFrame } | { ok: false; reason: "ignored" | "invalid" } {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { ok: false, reason: "invalid" }; }
  const type = (value as { type?: unknown } | null)?.type;
  if (typeof type === "string" && !KNOWN.has(type)) return { ok: false, reason: "ignored" };
  const parsed = AccountStreamServerFrameSchema.safeParse(value);
  return parsed.success ? { ok: true, frame: parsed.data } : { ok: false, reason: "invalid" };
}
