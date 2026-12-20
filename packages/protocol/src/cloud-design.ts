import { isDesignCanvasItemSummary, type DesignCanvasItem } from "./design-canvas-items";
import { DESIGN_RUNTIME_STYLE_PROPERTIES } from "./design-style-properties";
export { DESIGN_RUNTIME_STYLE_PROPERTIES };
import { designFrameFileSchema, DESIGN_DIRECTORY_ID_PATTERN, sanitizeDesignDirectoryName } from "./design-path";
import { z } from "zod";

export const DESIGN_BRIDGE_PATH = "/v2/worker/design";
export const DESIGN_BRIDGE_PROTOCOL = "zeros.worker.design.v1";
export const DIRECT_DESIGN_FEATURE = "direct-design-v1";
export const DESIGN_PREVIEW_FEATURE = "direct-design-preview-v1";
export const DESIGN_CANVAS_FEATURE = "direct-design-canvas-v1";
export const DESIGN_EDIT_FEATURE = "direct-design-edit-v1";
export const DESIGN_APP_FEATURE = "direct-design-app-v1";
export const DESIGN_INTERACTION_FEATURE = "direct-design-interaction-v1";
export const DESIGN_BOARD_FEATURE = "direct-design-board-v1";
export const DESIGN_STRUCTURE_FEATURE = "direct-design-tools-v3";
export const DESIGN_COMPACT_TOOLS_FEATURE = "direct-design-tools-v2";
export const DESIGN_TOOLS_FEATURE = "direct-design-tools-v1";
export const DESIGN_LAYOUT_FEATURE = "direct-design-layout-v1";
export const DESIGN_LAYER_FEATURE = "direct-design-layers-v1";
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
const item = z.custom<DesignCanvasItem>(value => isDesignCanvasItemSummary(value) &&
  value.kind !== "link" && value.kind !== "section");
const frame = z.object({ file: designFrameFileSchema.optional(), component: key.optional(), id: key, title, width: dimension, height: dimension, placement: placement.optional() }).strict();
const page = z.object({ items: z.array(item).max(256).optional(), id: key, title, frames: z.array(frame).max(1000) }).strict()
  .refine(({ frames }) => new Set(frames.map(item => item.id)).size === frames.length);
const conflictPath = z.string().min(1).max(4096).refine(path =>
  !/[\\:\u0000-\u001f]/.test(path) && !path.split("/").some(part => !part || part === "." || part === ".."));
const catalog = z.object({
  editing: z.literal(true).optional(), liveApp: z.literal(true).optional(),
  interaction: z.literal(true).optional(),
  board: z.literal(true).optional(),
  conflicts: z.array(conflictPath).min(1).max(64).optional(),
  layers: z.literal(true).optional(),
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
const position = z.number().min(0).max(16_384);
const point = { x: position, y: position };
const liveInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("watch"), session: id, enabled: z.boolean() }).strict(),
  z.object({ kind: z.literal("open"), app: z.literal(true).optional() }).strict(),
  z.object({ kind: z.literal("next"), session: id }).strict(),
  z.object({ kind: z.literal("close"), session: id }).strict(),
  z.object({ kind: z.literal("pick"), session: id, ...point }).strict(),
  z.object({ kind: z.literal("click"), session: id, ...point }).strict(),
  z.object({ kind: z.literal("scroll"), session: id, ...point, dx: z.number().min(-4096).max(4096), dy: z.number().min(-4096).max(4096) }).strict(),
  z.object({ kind: z.literal("type"), session: id, text: z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/) }).strict(),
  z.object({ kind: z.literal("key"), session: id, key: z.union([z.string().length(1).regex(/^[^\u0000-\u001f]$/),
    z.enum(["Backspace", "Enter", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape", "Tab"])]) }).strict(),
  z.object({ kind: z.literal("capture"), session: id, point: z.object(point).strict().optional() }).strict(),
]);
export type DesignLiveInput = z.infer<typeof liveInput>;
const pick = z.object({ selector: z.string().max(1024).optional(), tag: z.string().max(80), x: coordinate, y: coordinate, width: dimension, height: dimension }).strict();
const playback = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("start") }).strict(),
  z.object({ kind: z.literal("next"), session: id }).strict(),
  z.object({ kind: z.literal("close"), session: id }).strict(),
]);
export type DesignPlayback = z.infer<typeof playback>;
const inspect = z.object({ nodeId: z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/u).optional(),
  state: z.enum(["normal", "hover", "focus", "active"]) }).strict();
export type DesignInspectionTarget = z.infer<typeof inspect>;
const inspection = z.object({
  issues: z.array(z.string().max(128)).max(32),
  properties: z.array(z.object({ property: z.string().max(100), authored: z.string().max(256),
    source: z.string().max(200), value: z.string().max(256) }).strict()).max(100),
  variables: z.array(z.object({ name: z.string().regex(/^--[a-zA-Z0-9_-]{1,100}$/), value: z.string().max(256) }).strict()).max(128),
}).strict();
const preview = z.object({ revision, png, inspection: inspection.optional(), session: id.optional(), pick: pick.optional(), fragment: source.optional() }).strict();
const unchanged = z.object({ revision, unchanged: z.literal(true) }).strict();
const sourceResult = z.object({ revision, source }).strict();
const nodeId = z.string().min(1).max(256).regex(/^[^\u0000-\u001f]+$/u);
const layerText = z.string().max(16_384).refine(value => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value));
export const DESIGN_LAYER_PROPERTIES = ["color", "background-color", "font-size", "font-weight", "border-radius",
  "width", "height", "padding", "opacity"] as const;
const property = z.enum(DESIGN_LAYER_PROPERTIES);
export type DesignLayerProperty = z.infer<typeof property>;
const styles = z.partialRecord(property, z.string().max(256));
export function validLayerValue(name: DesignLayerProperty, value: string): boolean {
  if (name === "color" || name === "background-color")
    return /^(?:#(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8})|transparent|currentcolor)$/i.test(value);
  if (name === "opacity") return /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value);
  if (name === "font-weight") return /^(?:[1-9]00|normal|bold)$/.test(value);
  return /^(?:0|(?:0|[1-9]\d{0,3})(?:\.\d+)?(?:px|em|rem|%))$/.test(value);
}
const move = z.object({ x: coordinate.int(), y: coordinate.int() }).strict();
const optionName = z.string().max(32).regex(/^[a-z][a-z0-9-]*$/);
const optionText = z.string().max(2048).refine(value => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value));
const box = z.object({
  x: coordinate, y: coordinate, width: coordinate.positive(), height: coordinate.positive(),
  styleBase: z.number().int().min(0).max(2047).optional(),
  styleIndex: z.number().int().min(0).max(2047).optional(),
  computed: styles, offset: move.optional(), order: z.number().int(),
}).strict();
export type DesignLayerBox = z.infer<typeof box>;
const inspectorProperties = new Set(DESIGN_RUNTIME_STYLE_PROPERTIES.map(name =>
  name.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase())));
for (const property of ["--zeros-layout-origin-flow", "--zeros-layout-x", "--zeros-layout-y"])
  inspectorProperties.add(property);
const declaration = z.string().min(1).max(2048)
  .refine(value => !/[;{}\\\x00]|url\s*\(|@import|expression\s*\(/i.test(value));
const editStyles = z.record(z.string().refine(key => inspectorProperties.has(key)), declaration.nullable())
  .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 64);
const copies = z.array(z.object({ nodeId, duplicate: z.string().regex(/^copy-[a-f0-9-]{36}$/) }).strict())
  .min(1).max(32).refine(items => new Set(items.map(item => item.nodeId)).size === items.length &&
    new Set(items.map(item => item.duplicate)).size === items.length);
const structure = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("paste"), items: copies, from: z.object({ frameId: key, revision }).strict() }).strict(),
  z.object({ kind: z.literal("duplicate"), items: copies }).strict(),
  z.object({ kind: z.literal("delete"), ids: z.array(nodeId).min(1).max(32).refine(ids => new Set(ids).size === ids.length) }).strict(),
  z.object({ kind: z.literal("insert"), id: z.string().regex(/^(?:text|frame|rectangle)-[a-f0-9-]{1,64}$/),
    style: z.string().min(1).max(2048).regex(/^[a-zA-Z0-9:;.,%# _-]+$/),
    text: layerText.min(1).max(10_000).optional(), positionParent: z.literal(true).optional() }).strict(),
]);
export type DesignStructure = z.infer<typeof structure>;
export const DesignLayerPatchSchema = z.object({
  name: z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f]+$/u).nullable().optional(),
  variant: optionName.nullable().optional(),
  slot: optionName.nullable().optional(),
  structure: structure.optional(),
  transfer: z.object({ parentId: nodeId, beforeId: nodeId.nullable().optional(), styles: editStyles.optional(), duplicate: z.string().regex(/^copy-[a-f0-9-]{36}$/).optional() }).strict().optional(),
  updates: z.array(z.object({ nodeId, styles: editStyles }).strict()).min(1).max(64)
    .refine(items => new Set(items.map(item => item.nodeId)).size === items.length).optional(),
  restore: id.optional(),
  move: move.optional(),
  options: z.record(optionName, optionText.nullable()).refine(value => Object.keys(value).length <= 32).optional(),
  text: layerText.optional(),
  styles: z.partialRecord(property, z.string().max(64).nullable()).optional(),
}).strict().refine(patch => {
  const changes = Object.entries(patch.styles ?? {});
  if (patch.restore || patch.transfer || patch.structure) return Object.keys(patch).length === 1;
  return (patch.name !== undefined || patch.slot !== undefined || patch.variant !== undefined || !!patch.updates || patch.text !== undefined || changes.length > 0 || !!patch.move || !!Object.keys(patch.options ?? {}).length) &&
    changes.every(([key, value]) => value === null || validLayerValue(key as DesignLayerProperty, value));
});
export type DesignLayerPatch = z.infer<typeof DesignLayerPatchSchema>;
export const DesignLayersSchema = z.object({
  revision, restore: id.optional(), structure: z.literal(true).optional(),
  styleTable: z.array(z.partialRecord(z.enum(DESIGN_RUNTIME_STYLE_PROPERTIES), z.string().max(512))).max(2048).optional(),
  layers: z.array(z.object({
    id: nodeId, tag: z.string().min(1).max(128), title, depth: z.number().int().min(0).max(64),
    text: layerText.optional(), styles, box: box.optional(),
    variant: optionName.optional(), variants: z.array(optionName).max(64).optional(),
    slot: optionName.optional(), slots: z.array(optionName).max(32).optional(),
    options: z.array(z.object({ choices: z.array(optionText).max(64).optional(), name: optionName, value: optionText, fallback: optionText, overridden: z.boolean() }).strict()).max(32).optional(),
  }).strict()).max(2048),
}).strict().refine(({ layers }) => new Set(layers.map(layer => layer.id)).size === layers.length);
export type DesignLayers = z.infer<typeof DesignLayersSchema>;
export type DesignLayer = DesignLayers["layers"][number];
const layerTarget = target.extend({ editing: z.literal(true).optional(), revision, layout: z.literal(true).optional(), tools: z.union([z.literal(true), z.literal(2), z.literal(3)]).optional() }).strict();
const boardTitle = z.string().trim().min(1).max(120).refine(value => !/[\u0000-\u001f\uD800-\uDFFF]/u.test(value));
const frameChange = z.object({
  id: key, title: boardTitle.optional(), x: coordinate.optional(), y: coordinate.optional(),
  width: dimension.optional(), height: dimension.optional(),
}).strict();
export type DesignFrameChange = z.infer<typeof frameChange>;
const boardAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("frames"), operation: z.enum(["duplicate", "remove", "front", "back"]).optional(),
    changes: z.array(frameChange).min(1).max(32).refine(items => new Set(items.map(item => item.id)).size === items.length) }).strict(),
  z.object({ kind: z.literal("page"), operation: z.enum(["add", "rename", "remove"]), title: boardTitle.optional() }).strict(),
  z.object({ kind: z.literal("create"), x: coordinate, y: coordinate, width: dimension, height: dimension,
    tool: z.enum(["frame", "text", "rectangle"]), preset: z.enum(["Desktop", "Tablet", "Phone"]).optional(), fragment: source.optional(), fixedSize: z.boolean().optional(), text: layerText.optional() }).strict(),
  z.object({ kind: z.literal("put"), item, create: z.boolean() }).strict(),
  z.object({ kind: z.literal("remove"), id: key }).strict(),
  z.object({ kind: z.literal("restore"), token: id }).strict(),
  z.object({ kind: z.literal("move"), from: key, to: key, sourceRevision: revision, destinationRevision: revision,
    parent: nodeId, ids: z.array(nodeId).min(1).max(32).refine(ids => new Set(ids).size === ids.length) }).strict(),
  z.object({ kind: z.literal("link"), from: key, to: key, parent: nodeId, destinationRevision: revision }).strict(),
]);
const boardResult = z.object({ pageId: key.optional(), frameIds: z.array(key).max(32).optional(), canvasRevision: revision, restore: id, frameId: key.optional(), itemId: key.optional() }).strict();
export type BoardAction = z.infer<typeof boardAction>;
export type BoardResult = z.infer<typeof boardResult>;
const newFolder = directory.refine(name => !name.includes("/") && !name.startsWith("."));
const registered = target.pick({ directory: true, directoryId: true }).extend({ revision });
const libraryAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("new"), directory: newFolder }).strict(),
  z.object({ kind: z.literal("register"), directory }).strict(),
  registered.extend({ kind: z.literal("rename"), directory: newFolder, name: newFolder }).strict(),
  registered.extend({ kind: z.literal("unregister") }).strict(),
  registered.extend({ kind: z.literal("styles") }).strict(),
  registered.extend({ kind: z.literal("saveStyles"), expected: revision.nullable(), css: source,
    themes: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), label: z.string().trim().min(1).max(64), base: z.literal(true).optional() }).strict()).max(64).optional() }).strict(),
]);
const libraryResult = z.object({ directory, directoryId: target.shape.directoryId,
  revision, styles: z.object({ css: source, version: revision.nullable(),
    sources: z.array(z.object({ title: z.string().max(256), path: z.string().max(1024) }).strict()).max(16),
    themes: z.array(z.object({ id: key, label: z.string().max(64), base: z.literal(true).optional() }).strict()).max(64),
  }).strict().optional(),
}).strict();
export type DesignLibraryAction = z.infer<typeof libraryAction>;
export type DesignLibraryResult = z.infer<typeof libraryResult>;
const request = { type: z.literal("WORKSPACE_REQUEST"), id };
export const DesignRequestSchema = z.discriminatedUnion("op", [
  z.object({ ...request, op: z.literal("design.library"), params: target.pick({ workspaceId: true, repository: true }).extend({ action: libraryAction }).strict() }).strict(),
  z.object({ ...request, op: z.literal("design.canvas.apply"), params: target.omit({ frameId: true })
    .extend({ revision, pageId: key, action: boardAction }).strict() }).strict(),
  z.object({ ...request, op: z.literal("design.preview.catalog"), params: target.pick({ workspaceId: true, repository: true }).extend({ editing: z.literal(true).optional(), liveApp: z.literal(true).optional(), interaction: z.literal(true).optional(), board: z.literal(true).optional(), canvas: z.literal(true).optional(), tools: z.literal(true).optional(), layers: z.literal(true).optional(), sheets: z.literal(true).optional() }).strict() }).strict(),
  z.object({ ...request, op: z.literal("design.preview.live"), params: target.omit({ frameId: true })
    .extend({ revision, pageId: key, itemId: key, url: z.string().max(2048), input: liveInput.optional() }).strict() }).strict(),
  z.object({ ...request, op: z.literal("design.preview.sheet"), params: sheetTarget }).strict(),
  z.object({ ...request, op: z.literal("design.preview.render"), params: target.extend({ revision, inspect: inspect.optional(), playback: playback.optional(), knownRevision: revision.optional(), maxDimension: previewSize.optional() }).strict().refine(p => !p.inspect || (!p.playback && !p.knownRevision && !p.maxDimension)) }).strict(),
  z.object({ ...request, op: z.literal("design.layers.read"), params: layerTarget }).strict(),
  z.object({ ...request, op: z.literal("design.layers.apply"), params: layerTarget.extend({
    expectedRevision: revision, nodeId, patch: DesignLayerPatchSchema,
  }).strict() }).strict(),
  z.object({ ...request, op: z.literal("design.source.read"), params: target }).strict(),
  z.object({ ...request, op: z.literal("design.source.write"), params: target.extend({ expectedRevision: revision, source }).strict() }).strict(),
]);
export const DesignCancelSchema = z.object({ type: z.literal("DESIGN_CANCEL"), id }).strict();
export const DesignReplySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("WORKSPACE_RESPONSE"), requestId: id, result: z.union([sourceResult, libraryResult, catalog, preview, unchanged, sheet, boardResult, DesignLayersSchema]) }).strict(),
  z.object({ type: z.literal("WORKSPACE_ERROR"), requestId: id, code: z.enum(["unavailable", "conflict", "busy"]) }).strict(),
]);
export type DesignRequest = z.infer<typeof DesignRequestSchema>;
export type DesignReply = z.infer<typeof DesignReplySchema>;
export type DesignSourceRequest = Extract<DesignRequest, { op: "design.source.read" | "design.source.write" }>;
export type DesignLayerRequest = Extract<DesignRequest, { op: "design.layers.read" | "design.layers.apply" }>;
export type DesignBoardRequest = Extract<DesignRequest, { op: "design.canvas.apply" }>;
export type DesignLibraryRequest = Extract<DesignRequest, { op: "design.library" }>;
export type DesignPreviewRequest = Exclude<DesignRequest, DesignLibraryRequest | DesignSourceRequest | DesignLayerRequest | DesignBoardRequest>;
export type DesignSource = z.infer<typeof sourceResult>;
export type DesignPreviewCatalog = z.infer<typeof catalog>;
export type DesignPreviewImage = z.infer<typeof preview>;
export type DesignResult = DesignLibraryResult | BoardResult | DesignLayers | DesignPreviewSheet | DesignSource | DesignPreviewCatalog | DesignPreviewImage | z.infer<typeof unchanged>;
