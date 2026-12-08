import { z } from "zod";
import type { CloudPromptReceiptFrame } from "./prompt-contract.js";
import type { CloudV2HistoryState } from "./contract.js";
import type { CloudV2LiveState, CloudV2LiveTurn } from "./chat-live.js";

/** account-stream-v1: one WebSocket per signed-in device carrying change notices, never content. */
export const ACCOUNT_STREAM_FEATURE = "account-stream-v1";
export const ACCOUNT_STREAM_PATH = "/v2/cloud/account-stream";
export const ACCOUNT_STREAM_PROTOCOL = "zeros.cloud.v2.account-stream.v1";

export const ACCOUNT_STREAM_LIMITS = {
  /** Open streams per person on one replica; a further one is refused. */
  connectionsPerPerson: 8,
  /** Stream admissions per person per minute on one replica. */
  admissionsPerMinute: 20,
  /** Subscribe and unsubscribe requests per stream per minute; beyond it the stream is closed. */
  requestsPerMinute: 30,
  /** Workspaces named in one request. */
  idsPerRequest: 256,
  /** Workspaces one stream follows. */
  workspacesPerConnection: 512,
  /** Notices held for one stream while its access is re-checked; beyond this it is told to resync. */
  queuedNotices: 1024,
  /** Unsent bytes a slow reader may hold; beyond this it is resynced instead of buffered. */
  bufferedBytes: 1024 * 1024,
  /** Chats named in one subscription answer; a workspace beyond it is answered without its chats. */
  ackChats: 10_000,
  /** Chats in one `subscribed` frame; a longer answer is paged. */
  ackPageChats: 1_000,
} as const;

/** delta-v1: transcript content for the chats a client watches, advertised in `ready.features` while the server's
 * flag is on. A client sends `watch` and `unwatch` only after it is advertised. */
export const ACCOUNT_STREAM_DELTA_FEATURE = "delta-v1";
export const ACCOUNT_STREAM_DELTA_LIMITS = {
  /** Chats one stream watches; a further watch is refused. */
  watchesPerConnection: 2,
  /** A serialized `delta` frame above this is not sent: its watchers get the plain notice. */
  deltaBytes: 64 * 1024,
  /** Unsent bytes above which a stream gets plain notices instead of deltas. */
  deltaBufferedBytes: 256 * 1024,
  /** Delta bytes one stream may be sent in a rolling minute; beyond it, plain notices. */
  deltaBytesPerMinute: 2 * 1024 * 1024,
  /** A chat's next delta read starts at least this long after the previous one started. */
  deltaSpacingMs: 250,
  /** A read not answered by then sends its watchers the plain notice; the statement itself is cancelled sooner. */
  deltaReadTimeoutMs: 2_000,
} as const;

/** live-v1: each chat's turn state, advertised in `ready.features` while the server's flag is on. Released under the
 * receipt grant; `turn.userId` only where the read names senders. Identifiers, agent and model only: never content. */
export const ACCOUNT_STREAM_LIVE_FEATURE = "live-v1";
/** renew-v1: in-band re-authentication, advertised in `ready.features` while the server's flag is on. A client sends
 * `renew` only after it is advertised (an older server refuses the frame and closes 4003). */
export const ACCOUNT_STREAM_RENEW_FEATURE = "renew-v1";
/** reauth-v1 (CLOUD_V2_ACCOUNT_STREAM_REAUTH): `reauthenticate` on the open socket, advertised in `ready.features` while
 * the flag is on. A client sends it only after it is advertised. Any refusal closes ACCOUNT_STREAM_REAUTH_REFUSED, and
 * the client then signs in again through its full reconnect. */
export const ACCOUNT_STREAM_REAUTH_FEATURE = "reauth-v1";
export const ACCOUNT_STREAM_REAUTH_REFUSED = { code: 4004, reason: "reauth_refused" } as const;
/** topics-v1 (CLOUD_V2_ACCOUNT_STREAM_TOPICS): the desktop's server-sent event streams carried on this socket as topics
 * (Conductor's subscribe.batch), advertised in `ready.features` while the flag is on. A client sends `topic.*` frames
 * only after it is advertised. A topic this server does not serve now ends `unavailable`, and the client uses that
 * stream's own route instead. Each topic's `ready`, events and data are that route's, unchanged. */
export const ACCOUNT_STREAM_TOPICS_FEATURE = "topics-v1";
export const ACCOUNT_STREAM_TOPIC_NAMES = ["security", "device"] as const;
export type AccountStreamTopicName = typeof ACCOUNT_STREAM_TOPIC_NAMES[number];
/** Why a topic ended on a socket that stays open: the route's own reasons for closing its stream, and an unsubscribe. */
export const ACCOUNT_STREAM_TOPIC_ENDS = ["unavailable", "signals_unhealthy", "revoked", "unsubscribed"] as const;
export type AccountStreamTopicEnd = typeof ACCOUNT_STREAM_TOPIC_ENDS[number];

const uuid = z.string().uuid();
const requestId = z.string().min(1).max(64);
const workspaces = z.array(uuid).min(1).max(ACCOUNT_STREAM_LIMITS.idsPerRequest);
const chatId = z.string().min(1).max(256);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** topics-v1: `afterOffset` is the security stream's `?after=` cursor; the device topic names the device as the route's
 * headers do, and the route's opt-ins. */
export const AccountStreamTopicRequestSchema = z.discriminatedUnion("topic", [
  z.object({ topic: z.literal("security"), afterOffset: revision.optional() }).strict(),
  z.object({ topic: z.literal("device"), device: z.object({ deviceId: uuid, registrationId: uuid, instanceId: uuid }).strict(),
    options: z.object({ syncWanted: z.boolean(), syncHints: z.boolean(), heldHeartbeat: z.boolean(), notifyTurnKey: z.boolean() })
      .partial().strict().optional() }).strict(),
]);
export type AccountStreamTopicRequest = z.infer<typeof AccountStreamTopicRequestSchema>;

/** Strict, so a later field (per-chat content in C2) is refused by an older server rather than ignored. */
export const AccountStreamClientFrameSchema = z.discriminatedUnion("type", [
  /** `live` (live-v1): this socket wants live states, in this and later baselines and as `live` frames. */
  z.object({ type: z.literal("subscribe"), id: requestId, workspaces, live: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal("unsubscribe"), id: requestId, workspaces }).strict(),
  /** `revision`: the history revision the client stores for the chat. Watching a watched chat updates it. */
  z.object({ type: z.literal("watch"), id: requestId, workspaceId: uuid, chatId, revision }).strict(),
  z.object({ type: z.literal("unwatch"), id: requestId, workspaceId: uuid, chatId }).strict(),
  /** renew-v1: a fresh access token, verified exactly as the upgrade's bearer. Never logged. */
  z.object({ type: z.literal("renew"), id: requestId, token: z.string().min(1).max(16_384).regex(/^[\x21-\x7e]+$/) }).strict(),
  /** reauth-v1: the same, answered `reauthenticated` or closed ACCOUNT_STREAM_REAUTH_REFUSED. Never logged. */
  z.object({ type: z.literal("reauthenticate"), id: requestId, token: z.string().min(1).max(16_384).regex(/^[\x21-\x7e]+$/) }).strict(),
  /** topics-v1: each topic at most once, answered per topic by `topic.subscribed` or `topic.ended`. */
  z.object({ type: z.literal("topic.subscribe"), id: requestId, topics: z.array(AccountStreamTopicRequestSchema).min(1).max(ACCOUNT_STREAM_TOPIC_NAMES.length)
    .refine(topics => new Set(topics.map(entry => entry.topic)).size === topics.length, "Duplicate account-stream topic") }).strict(),
  /** topics-v1: answered `topic.ended` with `unsubscribed`, or nothing where the topic is not subscribed. */
  z.object({ type: z.literal("topic.unsubscribe"), id: requestId, topic: z.enum(ACCOUNT_STREAM_TOPIC_NAMES) }).strict(),
]);
export type AccountStreamClientFrame = z.infer<typeof AccountStreamClientFrameSchema>;

/** live-v1: the chat's own live revision (not the queue revision), its state, and the turn behind it. */
export type AccountStreamLive = { revision: number; state: CloudV2LiveState; turn?: CloudV2LiveTurn };
/** `queueRevision` is null where the person may read the chat's history but not its prompt receipts. `live` (live-v1,
 * receipts only) is named for a chat that is not idle; absent means idle. A live notice committed before the answer may
 * still arrive after it, but then every later notice for that chat follows it in order, so the client ends current. */
export type AccountStreamChatRevision = { chatId: string; revision: number; queueRevision: number | null; live?: AccountStreamLive };
/** The `messages.since` reply, verbatim: the rows changed after `fromRevision`, through `revision`. */
export type AccountStreamDelta = { resync: false; fromRevision: number; revision: number; messageCount: number;
  rows: Array<{ index: number; msgId: string; kind: string; payload: string; createdAt: number }>;
  historyState?: CloudV2HistoryState; senders?: Record<string, { userId: string } | null> };
/** Clients ignore frame types they do not know; later workspace-level frames are added that way. */
export type AccountStreamServerFrame =
  | { type: "ready"; state: "live" | "paused"; limits: typeof ACCOUNT_STREAM_LIMITS; features?: string[] }
  /** One page of an answer; `more: false` ends it. A workspace's chats may continue on the next page.
   * `refused` (last page only): not admitted now, or beyond the stream's limit. `chats: null`: more than the answer can name.
   * `history` and `receipts` are the grants the answer read; with `chats` not null, a chat it does not name has revision
   * 0 and, where `receipts`, queue revision 0. A narrower grant later is announced by `resync`. */
  | { type: "subscribed"; id: string; workspaces: Array<{ workspaceId: string; history: boolean; receipts: boolean; chats: AccountStreamChatRevision[] | null }>; refused: string[]; more: boolean }
  | { type: "unsubscribed"; id: string }
  /** paused: notices may be lost from now on. resync: complete again from here, following nothing; subscribe again
   * to what is wanted now. A subscribe the resync overtook is answered with no workspaces and none refused. */
  | { type: "state"; state: "live" | "paused" | "resync" }
  | { type: "messages"; workspaceId: string; chatId: string; revision: number }
  /** The relay's receipt frame, unchanged in meaning, for the workspace it belongs to. */
  | { type: "receipt"; workspaceId: string; frame: CloudPromptReceiptFrame }
  /** Access to this workspace ended; nothing more is sent for it. */
  | { type: "removed"; workspaceId: string }
  /** `refused`: the workspace is not followed on this stream, its standing has no `history`, the stream watches its
   * limit, or the feature is off. A watch ends with unwatch, the workspace's unfollow or removal, a move to another
   * organization, and resync. It ends silently: the client then gets plain notices. */
  | { type: "watched"; id: string; workspaceId: string; chatId: string; state: "on" | "refused" }
  | { type: "unwatched"; id: string }
  /** Sent in place of the `messages` notice for a watched chat, never both: each change reaches a watcher as exactly
   * one frame, a delta covering it or its plain notice, under the notice's own hold, re-check and drop rules. A
   * watcher whose stored revision is not the delta's `fromRevision` gets the plain notice, reads `messages.since`
   * itself and watches again with what it then stores. `organizationId` is the workspace's organization this stream
   * was admitted under at send; a watch ends when the workspace's organization changes. */
  | { type: "delta"; workspaceId: string; chatId: string; organizationId: string; delta: AccountStreamDelta }
  /** live-v1: a chat's turn state changed. Released under the receipt notice's own grant, hold and order; a client
   * keeps the highest `revision` it has applied per chat and drops anything older. */
  | ({ type: "live"; workspaceId: string; chatId: string } & AccountStreamLive)
  /** renew-v1: the socket closes with 4002 at `closesAt` (epoch ms) unless a `renew` for the same account and session
   * is accepted first. */
  | { type: "expiring"; closesAt: number }
  /** renew-v1: that `renew` was accepted; the new `closesAt` follows the fresh token's end. */
  | { type: "renewed"; id: string; closesAt: number }
  /** reauth-v1: that `reauthenticate` was accepted; the new `closesAt` follows the fresh token's end. */
  | { type: "reauthenticated"; id: string; closesAt: number }
  /** topics-v1: the topic is open on this socket; `ready` is its route's `ready` data. Its messages follow this frame. */
  /** `features`: what the topic offers beyond its route's ready (device-socket-liveness-v1); older clients ignore it. */
  | { type: "topic.subscribed"; id: string; topic: AccountStreamTopicName; ready: Record<string, unknown>; features?: string[] }
  /** topics-v1: one event of the topic's route, unchanged; `offset` where the route numbers its events (security's `id`). */
  | { type: "topic.message"; topic: AccountStreamTopicName; event: string; data: unknown; offset?: number }
  /** topics-v1: the topic ended on this socket, which stays open; `id` names the request it answers, if any. */
  | { type: "topic.ended"; topic: AccountStreamTopicName; code: AccountStreamTopicEnd; id?: string };
