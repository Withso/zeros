import type { DesignComponentIdentity, DesignFrameComponent, DesignFrameInstances } from "@zeros/protocol/design-catalog";
import { designFrameFileSchema } from "@zeros/protocol/design-path";
import type { DesignSurfaceCost } from "@zeros/protocol/design-surface";
import { z } from "zod";

/** `design.frames.confirm`: which of the prepared frames a canvas holds would
 * be prepared the same again, so only the others need preparing. */
export const DESIGN_FRAMES_CONFIRM_CAPABILITY = "design.frames.confirm.v1";
export const DESIGN_FRAMES_CONFIRM_LIMIT = 256;

/** Everything in a prepared frame that its sources decide. The source version
 * alone is not enough: whether a component's options applied, and what the
 * component behind an instance offers, change without changing what the frame
 * draws. Metadata the catalog decides is covered by the catalog's revision. */
export function designPreparedFrameKey(frame: {
  sourceVersion: string; modifiedAt: number; nodeCount: number; layerCount?: number; surfaceCost?: DesignSurfaceCost | null;
  component?: Pick<DesignFrameComponent, "notApplied">; instances?: Pick<DesignFrameInstances, "key" | "notApplied">; componentIdentity?: DesignComponentIdentity | null;
}): string {
  const { surfaceCost: cost, component, instances, componentIdentity: identity } = frame;
  return JSON.stringify([frame.sourceVersion, frame.modifiedAt, frame.nodeCount, frame.layerCount ?? null,
    cost ? [cost.sourceBytes, cost.nodes, cost.imageBytes] : cost === null, component ? component.notApplied ?? "" : null, instances ? [instances.key, instances.notApplied ?? ""] : null,
    identity ? [identity.kind, identity.kind === "main" ? identity.name : identity.nodeId] : identity === null]);
}

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const directoryId = z.string().regex(/^design_[A-Za-z0-9_-]{1,64}$/);

export const designFramesConfirmSchema = z.object({
  workspaceId: z.string().min(1).max(4096),
  directoryId,
  catalogRevision: revision,
  frames: z.array(z.object({ file: designFrameFileSchema, key: z.string().min(1).max(2048) }).strict())
    .min(1).max(DESIGN_FRAMES_CONFIRM_LIMIT).refine((frames) => new Set(frames.map((frame) => frame.file)).size === frames.length),
}).strict();

/** A frame left out of `confirmed` changed, or could not be checked: prepare it. */
export const designFramesConfirmReplySchema = z.object({
  directoryId,
  catalogRevision: revision,
  confirmed: z.array(designFrameFileSchema).max(DESIGN_FRAMES_CONFIRM_LIMIT),
  /** Changes with every file a frame's lint reads beside the frame's own
   * sources. Rows linted between two equal values are still current. */
  lintInputs: revision,
}).strict();
export type DesignFramesConfirmation = Pick<z.infer<typeof designFramesConfirmReplySchema>, "confirmed" | "lintInputs">;
