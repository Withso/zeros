import { z } from "zod";
import type { CloudPromptReceiptFrame } from "@zeros/protocol/cloud-v2-prompts";
import type { AccountStreamLive } from "@zeros/protocol/cloud-v2-account-stream";

/** Main → renderer events and renderer → main commands for the account stream (account-stream-v1). */
export const ACCOUNT_STREAM_STATE_EVENT = "cloud-account-stream";
export const ACCOUNT_STREAM_NOTICE_EVENT = "cloud-account-notice";
export const ACCOUNT_STREAM_LIVE_EVENT = "cloud-account-live";

/** live-v1: a chat's turn state other than idle. */
export type AccountStreamLiveChat = { state: Exclude<AccountStreamLive["state"], "idle">; revision: number; startedAt?: number };
/** Every followed chat that is not idle, by lower-case workspace id then chat id. Empty while the stream proves nothing,
 * so a Mac shows another Mac's turn only from a live socket's answer and the frames after it. */
export type AccountStreamLiveSnapshot = Record<string, Record<string, AccountStreamLiveChat>>;
export const ACCOUNT_STREAM_LIVE_IDLE: AccountStreamLiveSnapshot = Object.freeze({}) as AccountStreamLiveSnapshot;

/** A workspace's last complete answer (`chats` not null): the grants it read, and the queue revision of each chat it
 * named. A chat it did not name, including one created since, has queue revision 0 where `receipts`. */
export type AccountStreamWorkspaceProof = { history: boolean; receipts: boolean; queues: Record<string, number>;
  /** Its turns come too (live-v1): a chat that the live snapshot doesn't name is idle. */
  turns?: true };
/**
 * What the stream proves right now. `answered`: workspaces whose last answer admitted them. `proven`: those whose last
 * answer was complete. A workspace answered with `chats: null`, a refused or removed workspace, a paused stream or a
 * socket that is not open prove nothing.
 */
export type AccountStreamState = { open: boolean; live: boolean; answered: string[]; proven: Record<string, AccountStreamWorkspaceProof>;
  /** Changes whenever what the stream proves may have changed: a socket opened or closed, a state frame, a complete
   * answer. A queue revision proven under one generation is not proven under the next. */
  generation: number };
export const ACCOUNT_STREAM_IDLE: AccountStreamState = { open: false, live: false, answered: [], proven: {}, generation: 0 };

type Scope = { organizationId: string; workspaceId: string };
/** `messages`: a history revision this Mac's cache does not hold yet (checked in main). `receipt`: the relay's receipt
 * frame, unfiltered, because the prompt channel needs every revision to tell a gap from a stale frame. */
export type AccountStreamNotice =
  | Scope & { kind: "messages"; chatId: string; revision: number }
  | Scope & { kind: "receipt"; frame: CloudPromptReceiptFrame };

/** The renderer's follow set: non-archived cloud workspaces of this account. */
export const AccountStreamFollowSchema = z.object({
  workspaces: z.array(z.object({ organizationId: z.string().uuid(), workspaceId: z.string().uuid() }).strict()).max(4096),
}).strict();
export type AccountStreamFollow = z.infer<typeof AccountStreamFollowSchema>;

/** History notices for this workspace are complete: an open, live stream whose last answer named it (`answered`). */
export function accountStreamFollows(state: AccountStreamState, workspaceId: string): boolean {
  return state.open && state.live && state.answered.includes(workspaceId.toLowerCase());
}

/** The queue revision a chat's receipt polls may rely on: an open, live stream whose last complete answer granted
 * receipts. Undefined where the polls must run. */
export function accountStreamQueueRevision(state: AccountStreamState, workspaceId: string, chatId: string): number | undefined {
  const proof = state.open && state.live ? state.proven[workspaceId.toLowerCase()] : undefined;
  return proof?.receipts ? proof.queues[chatId] ?? 0 : undefined;
}

/** Every turn of this workspace is in the live snapshot: nobody works in it while that names no chat. */
export function accountStreamProvesTurns(state: AccountStreamState, workspaceId: string): boolean {
  return state.open && state.live && state.proven[workspaceId.toLowerCase()]?.turns === true;
}

/** Every history change of this workspace arrives as a notice: an open, live stream whose last complete answer granted
 * history. The stored-progress clock may then rest. */
export function accountStreamProvesHistory(state: AccountStreamState, workspaceId: string): boolean {
  return state.open && state.live && state.proven[workspaceId.toLowerCase()]?.history === true;
}
