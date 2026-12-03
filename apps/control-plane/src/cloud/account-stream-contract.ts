import { z } from "zod";
import type { CloudPromptReceiptFrame } from "./prompt-contract.js";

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

const uuid = z.string().uuid();
const requestId = z.string().min(1).max(64);
const workspaces = z.array(uuid).min(1).max(ACCOUNT_STREAM_LIMITS.idsPerRequest);

/** Strict, so a later field (per-chat content in C2) is refused by an older server rather than ignored. */
export const AccountStreamClientFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), id: requestId, workspaces }).strict(),
  z.object({ type: z.literal("unsubscribe"), id: requestId, workspaces }).strict(),
]);
export type AccountStreamClientFrame = z.infer<typeof AccountStreamClientFrameSchema>;

/** `queueRevision` is null where the person may read the chat's history but not its prompt receipts. */
export type AccountStreamChatRevision = { chatId: string; revision: number; queueRevision: number | null };
/** Clients ignore frame types they do not know; later workspace-level frames are added that way. */
export type AccountStreamServerFrame =
  | { type: "ready"; state: "live" | "paused"; limits: typeof ACCOUNT_STREAM_LIMITS }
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
  | { type: "removed"; workspaceId: string };
