import { z } from "zod";
import { CloudV2PromptCounterSchema } from "./cloud-v2-prompts";
import { MAX_BRIDGE_FRAME_BYTES } from "./schemas";

export const WorkspaceMessageRowSchema = z.object({
  msgId: z.string().min(1).max(256),
  kind: z.string().max(64),
  payload: z.string().max(MAX_BRIDGE_FRAME_BYTES),
  createdAt: z.number().int().nonnegative(),
}).strict();

export function transcriptFits(rows: readonly z.infer<typeof WorkspaceMessageRowSchema>[]) {
  let remaining = MAX_BRIDGE_FRAME_BYTES;
  const encoder = new TextEncoder();
  for (const { payload } of rows) {
    if (payload.length > remaining) return false;
    remaining -= encoder.encode(payload).length;
    if (remaining < 0) return false;
  }
  return true;
}

export const WorkspaceHistoryStateSchema = z.object({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  beforeEpoch: CloudV2PromptCounterSchema.refine(value => !/[^0-9]/.test(value)).optional(),
}).strict();
