import { z } from "zod";
import type { CloudPromptReceiptFrame } from "@zeros/protocol/cloud-v2-prompts";

/** Main → renderer events and renderer → main commands for the account stream (account-stream-v1). */
export const ACCOUNT_STREAM_STATE_EVENT = "cloud-account-stream";
export const ACCOUNT_STREAM_NOTICE_EVENT = "cloud-account-notice";

/**
 * What the stream proves right now. `proven` maps, per workspace, each chat whose prompt queue revision the last
 * complete `subscribed` answer named (non-null) to that revision. A workspace answered with `chats: null`, a chat with a null queue
 * revision, a refused or removed workspace, a paused stream or a socket that is not open prove nothing.
 */
export type AccountStreamState = { open: boolean; live: boolean; answered: string[]; proven: Record<string, Record<string, number>> };
export const ACCOUNT_STREAM_IDLE: AccountStreamState = { open: false, live: false, answered: [], proven: {} };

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

/** Condition for retiring a receipt poll: an open, live stream whose last answer named this chat's queue revision. */
export function accountStreamProves(state: AccountStreamState, workspaceId: string, chatId: string): boolean {
  return state.open && state.live && state.proven[workspaceId.toLowerCase()]?.[chatId] !== undefined;
}
