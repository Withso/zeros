// The desktop's parser for account-stream-v1. The control plane keeps its own schema in
// apps/control-plane/src/cloud/account-stream-contract.ts; account-stream-contract-parity.test.ts proves they agree.
import { z } from "zod";
import { CloudPromptReceiptFrameSchema } from "./cloud-v2-prompts";

/** account-stream-v1: one WebSocket per signed-in device carrying change notices, never content. */
export const ACCOUNT_STREAM_FEATURE = "account-stream-v1";
export const ACCOUNT_STREAM_PATH = "/v2/cloud/account-stream";
export const ACCOUNT_STREAM_PROTOCOL = "zeros.cloud.v2.account-stream.v1";
/** The server's bounds a client must respect: ids per request, and workspaces one stream follows. */
export const ACCOUNT_STREAM_IDS_PER_REQUEST = 256;
export const ACCOUNT_STREAM_WORKSPACES_PER_CONNECTION = 512;

const uuid = z.string().uuid();
const requestId = z.string().min(1).max(64);
const workspaces = z.array(uuid).min(1).max(ACCOUNT_STREAM_IDS_PER_REQUEST);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const AccountStreamClientFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), id: requestId, workspaces }).strict(),
  z.object({ type: z.literal("unsubscribe"), id: requestId, workspaces }).strict(),
]);
export type AccountStreamClientFrame = z.infer<typeof AccountStreamClientFrameSchema>;

/** `queueRevision` is null where the person may read the chat's history but not its prompt receipts. */
export const AccountStreamChatRevisionSchema = z.object({ chatId: z.string().min(1).max(256), revision,
  queueRevision: revision.nullable() }).strict();
export type AccountStreamChatRevision = z.infer<typeof AccountStreamChatRevisionSchema>;

/** Server frames are read leniently in one way only: an unknown frame type is ignored by the client (see
 * `parseAccountStreamServerFrame`), so the server may add frame types. Known frames are strict. */
export const AccountStreamServerFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), state: z.enum(["live", "paused"]), limits: z.record(z.string(), z.number()) }).strict(),
  z.object({ type: z.literal("subscribed"), id: requestId,
    workspaces: z.array(z.object({ workspaceId: uuid, chats: z.array(AccountStreamChatRevisionSchema).nullable() }).strict()),
    refused: z.array(uuid), more: z.boolean() }).strict(),
  z.object({ type: z.literal("unsubscribed"), id: requestId }).strict(),
  z.object({ type: z.literal("state"), state: z.enum(["live", "paused", "resync"]) }).strict(),
  z.object({ type: z.literal("messages"), workspaceId: uuid, chatId: z.string().min(1).max(256), revision }).strict(),
  z.object({ type: z.literal("receipt"), workspaceId: uuid, frame: CloudPromptReceiptFrameSchema }).strict(),
  z.object({ type: z.literal("removed"), workspaceId: uuid }).strict(),
]);
export type AccountStreamServerFrame = z.infer<typeof AccountStreamServerFrameSchema>;
const KNOWN = new Set(["ready", "subscribed", "unsubscribed", "state", "messages", "receipt", "removed"]);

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
