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
  queueRevision: revision.nullable() });
export type AccountStreamChatRevision = z.infer<typeof AccountStreamChatRevisionSchema>;

// The relay's receipt frame with its unknown keys dropped. The revision-only form refuses the full form's fields, so a
// full receipt with a wrong field is invalid rather than read as revision-only.
const [FullReceipt, RevisionReceipt] = CloudPromptReceiptFrameSchema.options;
const absent = z.never().optional();
const ReceiptFrameSchema = z.union([z.object(FullReceipt.shape),
  z.object({ ...RevisionReceipt.shape, userMessageId: absent, sequence: absent, state: absent, cancelRequested: absent })]);

/** Server frames are read leniently, so the server may add to them without breaking released clients: a frame type
 * this client does not know is ignored (`parseAccountStreamServerFrame`), and a field it does not know, at any level, is
 * dropped. What the client sends stays strict. */
export const AccountStreamServerFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), state: z.enum(["live", "paused"]), limits: z.record(z.string(), z.number()) }),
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
