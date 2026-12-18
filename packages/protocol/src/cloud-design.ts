import { DESIGN_DIRECTORY_ID_PATTERN, sanitizeDesignDirectoryName } from "./design-path";
import { z } from "zod";

export const DESIGN_BRIDGE_PATH = "/v2/worker/design";
export const DESIGN_BRIDGE_PROTOCOL = "zeros.worker.design.v1";
export const DIRECT_DESIGN_FEATURE = "direct-design-v1";
export const DESIGN_PREVIEW_FEATURE = "direct-design-preview-v1";
export const DESIGN_CANVAS_FEATURE = "direct-design-canvas-v1";
export const DESIGN_SHEET_FEATURE = "direct-design-sheet-v1";
export const designSheetLimit = (edge: number) => edge <= 128 ? 24 : edge === 384 ? 6 : 1;
const previewSize = z.union([z.literal(32), z.literal(64), z.literal(128), z.literal(384), z.literal(1280), z.literal(2048)]);
export type DesignPreviewSize = z.infer<typeof previewSize>;
export const DESIGN_LIMITS = { pending: 4, pngChars: 1_900_000, maxEdge: 2048, bytes: 2 * 1024 * 1024, source: 256 * 1024, timeoutMs: 15_000 } as const;

const id = z.string().uuid();
const key = z.string().min(1).max(128).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
// Reject lone UTF-16 surrogates that would silently change when written as UTF-8.
const source = z.string().max(DESIGN_LIMITS.source).refine(value => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value));
const directory = z.string().min(1).max(512).refine(value => sanitizeDesignDirectoryName(value) === value && !value.includes(":"));
const target = z.object({
  workspaceId: id, repository: z.string().max(256).regex(/^[\w-]+\/[\w.-]+$/), directory, directoryId: z.string().regex(DESIGN_DIRECTORY_ID_PATTERN), frameId: key,
}).strict();
const title = z.string().max(120);
const dimension = z.number().min(1).max(16_384);
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);
const placement = z.object({ x: coordinate, y: coordinate, z: z.number().int().min(0).max(1000) }).strict();
const frame = z.object({ id: key, title, width: dimension, height: dimension, placement: placement.optional() }).strict();
const page = z.object({ id: key, title, frames: z.array(frame).max(1000) }).strict()
  .refine(({ frames }) => new Set(frames.map(item => item.id)).size === frames.length);
const catalog = z.object({
  sheets: z.literal(true).optional(),
  directories: z.array(z.object({
    directory, directoryId: target.shape.directoryId, revision, pages: z.array(page).max(64),
  }).strict()).max(32),
}).strict();
// Check the PNG signature and IHDR before handing VM bytes to a desktop
// image decoder. The transfer limit alone does not bound decoded dimensions.
const png = z.string().min(44).max(DESIGN_LIMITS.pngChars).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value => {
  if (value.length % 4 || !value.startsWith("iVBORw0KGgoAAAANSUhEUg")) return false;
  try {
    const header = atob(value.slice(0, 32));
    const bytes = new DataView(Uint8Array.from(header, char => char.charCodeAt(0)).buffer);
    return [bytes.getUint32(16), bytes.getUint32(20)].every(size => size > 0 && size <= DESIGN_LIMITS.maxEdge);
  } catch { return false; }
});
const sheetTarget = target.omit({ frameId: true }).extend({
  revision, maxDimension: z.union([z.literal(32), z.literal(64), z.literal(128), z.literal(384)]),
  items: z.array(z.object({ frameId: key, knownRevision: revision.optional() }).strict()).min(1).max(24),
}).strict().refine(({ items, maxDimension }) => items.length <= designSheetLimit(maxDimension) &&
  new Set(items.map(item => item.frameId)).size === items.length);
const offset = z.number().int().min(0).max(DESIGN_LIMITS.maxEdge);
const side = z.number().int().min(1).max(384);
const crop = z.object({ x: offset, y: offset, width: side, height: side }).strict();
const sheet = z.object({
  sheet: png.optional(),
  processed: z.number().int().min(1).max(24).optional(),
  tiles: z.array(z.object({ frameId: key, revision, crop: crop.optional() }).strict()).max(24),
}).strict().refine(({ tiles, sheet }) => tiles.some(tile => tile.crop) === !!sheet &&
  new Set(tiles.map(tile => tile.frameId)).size === tiles.length);
export { sheet as DesignPreviewSheetSchema };
export type DesignPreviewSheet = z.infer<typeof sheet>;
export type DesignSheetTarget = z.infer<typeof sheetTarget>;
const preview = z.object({ revision, png }).strict();
const unchanged = z.object({ revision, unchanged: z.literal(true) }).strict();
const sourceResult = z.object({ revision, source }).strict();
const request = { type: z.literal("WORKSPACE_REQUEST"), id };
export const DesignRequestSchema = z.discriminatedUnion("op", [
  z.object({ ...request, op: z.literal("design.preview.catalog"), params: target.pick({ workspaceId: true, repository: true }).extend({ canvas: z.literal(true).optional(), sheets: z.literal(true).optional() }).strict() }).strict(),
  z.object({ ...request, op: z.literal("design.preview.sheet"), params: sheetTarget }).strict(),
  z.object({ ...request, op: z.literal("design.preview.render"), params: target.extend({ revision, knownRevision: revision.optional(), maxDimension: previewSize.optional() }).strict() }).strict(),
  z.object({ ...request, op: z.literal("design.source.read"), params: target }).strict(),
  z.object({ ...request, op: z.literal("design.source.write"), params: target.extend({ expectedRevision: revision, source }).strict() }).strict(),
]);
export const DesignCancelSchema = z.object({ type: z.literal("DESIGN_CANCEL"), id }).strict();
export const DesignReplySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("WORKSPACE_RESPONSE"), requestId: id, result: z.union([sourceResult, catalog, preview, unchanged, sheet]) }).strict(),
  z.object({ type: z.literal("WORKSPACE_ERROR"), requestId: id, code: z.enum(["unavailable", "conflict", "busy"]) }).strict(),
]);
export type DesignRequest = z.infer<typeof DesignRequestSchema>;
export type DesignReply = z.infer<typeof DesignReplySchema>;
export type DesignSourceRequest = Extract<DesignRequest, { op: "design.source.read" | "design.source.write" }>;
export type DesignPreviewRequest = Exclude<DesignRequest, DesignSourceRequest>;
export type DesignSource = z.infer<typeof sourceResult>;
export type DesignPreviewCatalog = z.infer<typeof catalog>;
export type DesignPreviewImage = z.infer<typeof preview>;
export type DesignResult = DesignPreviewSheet | DesignSource | DesignPreviewCatalog | DesignPreviewImage | z.infer<typeof unchanged>;
