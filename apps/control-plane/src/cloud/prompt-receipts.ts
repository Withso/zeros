import type pg from "pg";
import { z } from "zod";
import { postgresNotificationSubscription, type PostgresNotificationSubscription } from "../postgres-notifications.js";
import { CloudV2PromptCounterSchema, CloudV2PromptIdSchema, CloudV2PromptStateSchema, type CloudPromptReceiptFrame } from "./prompt-contract.js";

export const CLOUD_V2_PROMPT_RECEIPTS_CHANNEL = "zeros_cloud_v2_prompt_receipts";
const base = { workspaceId: z.string().uuid(), chatId: CloudV2PromptIdSchema,
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), epoch: CloudV2PromptCounterSchema };
const NoticeSchema = z.union([
  z.object({ ...base, userMessageId: CloudV2PromptIdSchema, sequence: CloudV2PromptCounterSchema, state: CloudV2PromptStateSchema,
    cancelRequested: z.boolean() }).strict(),
  z.object(base).strict(),
]);

export interface PromptReceiptSink {
  /** Whether any admitted client in this workspace's room negotiated receipts. Checked before any other work. */
  wantsPromptReceipts(workspaceId: string): boolean;
  promptReceipt(workspaceId: string, frame: CloudPromptReceiptFrame): void;
  /** false: notices may be lost from now on. true: the LISTEN session is (again) complete from this point. */
  promptReceiptStream(healthy: boolean): void;
}

export function parsePromptReceiptNotice(payload: string | undefined, wanted: (workspaceId: string) => boolean):
  { workspaceId: string; frame: CloudPromptReceiptFrame } | null {
  if (!payload || payload.length > 8_000) return null;
  let value: unknown;
  try { value = JSON.parse(payload); } catch { return null; }
  const workspaceId = (value as { workspaceId?: unknown } | null)?.workspaceId;
  if (typeof workspaceId !== "string" || !wanted(workspaceId)) return null;
  const parsed = NoticeSchema.safeParse(value);
  if (!parsed.success) return null;
  const { workspaceId: _workspace, ...frame } = parsed.data;
  return { workspaceId, frame: { type: "CLOUD_PROMPT_RECEIPT", ...frame } };
}

/** Rides the process's shared LISTEN session. Forwarding reads nothing from the database. */
export function startPromptReceiptNotifications(listenerPool: pg.Pool, sink: PromptReceiptSink): PostgresNotificationSubscription {
  const subscription = postgresNotificationSubscription(listenerPool, {
    channels: [CLOUD_V2_PROMPT_RECEIPTS_CHANNEL],
    onReady: () => sink.promptReceiptStream(true),
    onDisconnect: () => sink.promptReceiptStream(false),
    onNotification: notice => {
      const parsed = parsePromptReceiptNotice(notice.payload, id => sink.wantsPromptReceipts(id));
      if (parsed) sink.promptReceipt(parsed.workspaceId, parsed.frame);
    },
  });
  void subscription.start().catch(() => {});
  return subscription;
}
