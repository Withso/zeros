import { z } from "zod";

/**
 * The desktop's own Design operations (`design.*` workspace requests) on a
 * cloud workspace's direct Design socket. The VM runs the desktop engine's
 * Design routes, so the canvas, inspector and every editing tool are the
 * Local ones; nothing goes through the relay or the control plane.
 */
export const DESIGN_ENGINE_FEATURE = "direct-design-engine-v1";
/** Replies carry frame sources and thumbnail batches, so they are larger than file reads. */
export const DESIGN_ENGINE_LIMITS = { pending: 12, requestBytes: 8 * 1024 * 1024, replyBytes: 16 * 1024 * 1024, timeoutMs: 120_000 } as const;
/** The worker's Design capabilities ride in the direct socket's ENGINE_READY, bounded like engine capability lists. */
export const DESIGN_ENGINE_MAX_CAPABILITIES = 64;

const id = z.string().uuid();
const capability = z.string().min(1).max(96).regex(/^[a-z][a-z0-9.-]*$/);
/** A cloud workspace key, or one of its repository keys. */
export const designEngineWorkspaceKey = z.string().max(512)
  .regex(/^cloud:\/\/[0-9a-f-]{36}\/[0-9a-f-]{36}(?:\/[A-Za-z0-9_.-]{1,100})?$/);

export const DesignEngineRequestSchema = z.object({
  type: z.literal("DESIGN_ENGINE_REQUEST"),
  id,
  op: z.string().regex(/^design\.[A-Za-z][A-Za-z0-9.]{0,95}$/),
  params: z.record(z.string(), z.unknown()).refine(params => designEngineWorkspaceKey.safeParse(params.workspaceId).success),
}).strict();

export const DesignEngineReplySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("DESIGN_ENGINE_RESPONSE"), requestId: id, result: z.unknown() }).strict(),
  z.object({
    type: z.literal("DESIGN_ENGINE_ERROR"),
    requestId: id,
    code: z.string().min(1).max(64).regex(/^[A-Z][A-Z0-9_]*$/),
    message: z.string().max(4096),
    remediation: z.string().max(4096).optional(),
  }).strict(),
]);

export const designEngineCapabilitiesSchema = z.array(capability).max(DESIGN_ENGINE_MAX_CAPABILITIES);

export type DesignEngineRequest = z.infer<typeof DesignEngineRequestSchema>;
export type DesignEngineReply = z.infer<typeof DesignEngineReplySchema>;
