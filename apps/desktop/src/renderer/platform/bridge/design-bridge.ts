
import { DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_CUT_PASTE_CAPABILITY, DESIGN_LINKED_COMPONENT_COPY_CAPABILITY, type DesignComponentCopy, type DesignRelocation, type DesignMovementGuard } from "@zeros/protocol/design-relocation";
import {
  designFoundationManifestSchema,
  designTransactionSchema,
  type DesignFoundationManifest,
  type DesignTransaction,
} from "@zeros/design-core";
import type {
  DesignAuthoredKeyframes,
  DesignApiApplyResult,
  DesignDocumentSummary,
  DesignStyleProvenance,
} from "@zeros/design-web";
import type { DesignRuntimeMatchedDeclaration } from "@zeros/protocol/design-runtime";
import {
  DESIGN_CAPTURE_TIMEOUT_MS,
  DESIGN_PREVIEW_JOBS_CAPABILITY,
  DESIGN_PREVIEW_JOB_TIMEOUT_MS,
  DesignCaptureCleanupUnconfirmedError,
  designPreviewReplySchema,
  designThumbnailsReplySchema,
  type DesignPreviewReply,
  type DesignThumbnailsReply,
} from "@zeros/protocol/design-capture";
import { designPageCatalogSchema, designPageIdSchema, normalizeDesignPagesSnapshot, type DesignPageSummary } from "@zeros/protocol/design-pages";
import { isDesignCanvasItemId, type DesignCanvasItem } from "@zeros/protocol/design-canvas-items";

/** What the canvas sends: an item's own fields; no id creates one. */
export type DesignCanvasItemInput = DesignCanvasItem extends infer Item ? Item extends DesignCanvasItem
  ? Omit<Item, "id"> & { id?: string } : never : never;
import { DESIGN_DIRECTORIES_CAPABILITY, designDirectoryChangeReplySchema, type DesignDirectoryChange, type DesignDirectoryChangeReply } from "@zeros/design-runtime/directories";
import { DESIGN_FRAMES_CONFIRM_CAPABILITY, designFramesConfirmReplySchema, designFramesConfirmSchema, type DesignFramesConfirmation } from "@zeros/design-runtime/frame-confirm";
import { DESIGN_COMPONENT_IDENTITY_CAPABILITY, DESIGN_COMPONENT_IDENTITY_PARAM, DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY, designMutationCatalogSchema, designPageScopedCatalogSchema, designPreparedFrameSchema, designFramesPrepareSchema, parseDesignFramesPrepareReply, type DesignComponentIdentity, type DesignMutationCatalog, type DesignPageHashes, type DesignPageScopedCatalog } from "@zeros/protocol/design-catalog";
import { DESIGN_SOURCE_SURFACES_CAPABILITY } from "@zeros/protocol/design-surface";
import { DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_FRAMES_PREPARE_LINT_CAPABILITY,
  DESIGN_OPTIONS_SHOW_NOTHING_PARAM, designFramesLintReplySchema, designFramesLintSchema,
} from "@zeros/protocol/design-catalog";
import {
  DESIGN_RECORDINGS_COLOR_SCHEME_CAPABILITY,
  DESIGN_RECORDINGS_READ_FAILURES_CAPABILITY,
  designRecordingsReadReplySchema,
  designRecordingsReplySchema,
  type DesignRecordingsReadReply,
  type DesignRecordingsReply,
} from "../../features/design-workspace/gpu/design-recordings-wire";
import { isCloudWorkspace } from "./cloud-workspace-key";

import type { RuntimeClient } from "./ws-client";
import { workspaceOp as rawWorkspaceOp, designNegotiationParams } from "./workspace-bridge";
import { designCaptureScheduler, type DesignCapturePriority } from "./design-capture-scheduler";

const directoryIds = new Map<string, string>();
export function rememberDesignDirectoryIdentity(workspaceId: string, directoryId: string): void {
  directoryIds.delete(workspaceId);
  directoryIds.set(workspaceId, directoryId);
  if (directoryIds.size > 64) directoryIds.delete(directoryIds.keys().next().value!);
}

const workspaceOp: typeof rawWorkspaceOp = (bridge, op, params = {}, ...rest) => {
  const directoryId = typeof params.workspaceId === "string" ? directoryIds.get(params.workspaceId) : undefined;
  return rawWorkspaceOp(bridge, op, { ...params, ...(directoryId ? { directoryId } : {}), ...designNegotiationParams(bridge, params.workspaceId) }, ...rest);
};

// A cold aggregate composes every frame; a healthy engine can exceed the generic RPC budget while the renderer revalidates its exact-key snapshot.
const DESIGN_AGGREGATE_READ_TIMEOUT_MS = 30_000;

export interface DesignFrameSummaryWire {
  file: string;
  frameId?: string;
  pageId?: string;
  title: string;
  /** Omitted by older remote engines; absence is a conventional frame. */
  kind?: "frame" | "text";
  width: number;
  height: number;
  x: number;
  y: number;
  z: number;
  nodeCount: number;
  /** Nodes Layers lists under the frame row (a seeded frame root is the row
   * itself). Omitted by older engines, which report only `nodeCount`. */
  layerCount?: number;
  modifiedAt: number;
}

export interface DesignFrameTreeNodeWire {
  tag: string;
  oid: string | null;
  text: string | null;
  children: DesignFrameTreeNodeWire[];
}

export interface DesignCanvasFrameWire extends DesignFrameSummaryWire {
  sourceVersion: string;
  surfaceCost?: import("@zeros/protocol/design-surface").DesignSurfaceCost | null;
  component?: import("@zeros/protocol/design-catalog").DesignFrameComponent;
  instances?: import("@zeros/protocol/design-catalog").DesignFrameInstances;
  componentIdentity?: DesignComponentIdentity | null;
}

/** Navigation metadata cannot authorize rendering or editing. */
export interface DesignFrameDescriptionWire extends Omit<DesignFrameSummaryWire, "nodeCount" | "layerCount" | "modifiedAt"> {
  preparation: "unprepared";
  sourceVersion?: never;
  nodeCount?: never;
  layerCount?: never;
  modifiedAt?: never;
}

export interface DesignFrameDocumentWire extends DesignCanvasFrameWire {
  source: string;
  srcDoc: string;
  tree: DesignFrameTreeNodeWire[];
}

export async function bridgeDesignPrepareFrames(bridge: RuntimeClient, input: {
  workspaceId: string; directoryId: string; catalogRevision: string; files: readonly string[]; lintFiles?: readonly string[];
}) {
  const { lintFiles, ...request } = input;
  const params = designFramesPrepareSchema.parse({ ...request,
    ...(bridge.supportsEngineCapability?.(DESIGN_SOURCE_SURFACES_CAPABILITY, input.workspaceId) ? { surfaceCosts: true } : {}),
    ...(bridge.supportsEngineCapability?.(DESIGN_COMPONENT_OPTIONS_CAPABILITY, input.workspaceId) ? { componentOptions: true } : {}),
    ...(bridge.supportsEngineCapability?.(DESIGN_COMPONENT_IDENTITY_CAPABILITY, input.workspaceId) ? { [DESIGN_COMPONENT_IDENTITY_PARAM]: true } : {}),
    ...(lintFiles?.length && bridge.supportsEngineCapability?.(DESIGN_FRAMES_PREPARE_LINT_CAPABILITY, input.workspaceId) ? { lintFiles } : {}),
  });
  if (!bridge.supportsEngineCapability?.(DESIGN_LAZY_PREPARATION_CAPABILITY, params.workspaceId))
    throw new Error("Design preparation requires a capable Local engine.");
  let retired = false;
  const off = bridge.onStatusChange?.((status) => { if (status !== "connected") retired = true; });
  try {
    // Use the directory that produced the descriptors, not a later remembered selection.
    const showsNothing = designNegotiationParams(bridge, params.workspaceId);
    const raw = await rawWorkspaceOp(bridge, "design.frames.prepare", { ...params, ...showsNothing }, 20_000);
    if (retired) throw new Error("Design preparation connection was retired.");
    const result = parseDesignFramesPrepareReply(raw, { optionsShowNothing: DESIGN_OPTIONS_SHOW_NOTHING_PARAM in showsNothing });
    const files = [...result.frames, ...result.errors].map((frame) => frame.file);
    if (result.directoryId !== params.directoryId || result.catalogRevision !== params.catalogRevision ||
      files.length !== params.files.length || new Set(files).size !== files.length || files.some((file) => !params.files.includes(file)))
      throw new Error("Invalid Design preparation coverage or owner.");
    return result;
  } finally { off?.(); }
}

/** Source lint rows for frames at the source versions the renderer holds;
 * null when the engine cannot answer design.frames.lint. */
export async function bridgeDesignLintFrames(bridge: RuntimeClient, input: {
  workspaceId: string; directoryId: string; frames: ReadonlyArray<{ file: string; sourceVersion: string }>;
}) {
  if (!bridge.supportsEngineCapability?.(DESIGN_FRAMES_LINT_CAPABILITY, input.workspaceId)) return null;
  const params = designFramesLintSchema.parse(input);
  let retired = false;
  const off = bridge.onStatusChange?.((status) => { if (status !== "connected") retired = true; });
  try {
    const reply = designFramesLintReplySchema.parse(await rawWorkspaceOp(bridge, "design.frames.lint", params, 20_000));
    if (retired) throw new Error("Design lint connection was retired.");
    const asked = new Map(params.frames.map((frame) => [frame.file, frame.sourceVersion]));
    const answered = new Set(reply.frames.map((frame) => frame.file));
    if (reply.frames.some((frame) => asked.get(frame.file) !== frame.sourceVersion) ||
      reply.checkedFiles.some((file) => !answered.has(file)) || reply.violations.some((row) => !answered.has(row.file)))
      throw new Error("Invalid Design lint coverage.");
    return reply;
  } finally { off?.(); }
}

/** Which of the prepared frames the renderer holds the engine would prepare
 * the same again; null when it cannot answer design.frames.confirm. */
export async function bridgeDesignConfirmFrames(bridge: RuntimeClient, input: {
  workspaceId: string; directoryId: string; catalogRevision: string; frames: ReadonlyArray<{ file: string; key: string }>;
}): Promise<DesignFramesConfirmation | null> {
  if (!bridge.supportsEngineCapability?.(DESIGN_FRAMES_CONFIRM_CAPABILITY, input.workspaceId)) return null;
  const params = designFramesConfirmSchema.parse(input);
  let retired = false;
  const off = bridge.onStatusChange?.((status) => { if (status !== "connected") retired = true; });
  try {
    const reply = designFramesConfirmReplySchema.parse(await rawWorkspaceOp(bridge, "design.frames.confirm", params, 10_000));
    if (retired) throw new Error("Design confirmation connection was retired.");
    const asked = new Set(params.frames.map((frame) => frame.file));
    if (reply.directoryId !== params.directoryId || reply.catalogRevision !== params.catalogRevision || reply.confirmed.some((file) => !asked.has(file)))
      throw new Error("Invalid Design confirmation coverage or owner.");
    return { confirmed: reply.confirmed, lintInputs: reply.lintInputs };
  } finally { off?.(); }
}

export interface DesignLintViolationWire {
  ruleId: string;
  severity: "error" | "warning";
  message: string;
  file: string;
  line: number;
  column: number;
  oid?: string;
  fix?: string;
}

export interface DesignLintReportWire {
  workspacePath: string;
  checkedFiles: string[];
  violations: DesignLintViolationWire[];
  healedOids: number;
}

export interface DesignTokenWire {
  name: string;
  syntax: string;
  inherits: boolean;
  initialValue: string;
  value: string;
  themeValues: Record<string, string>;
  usageCount: number;
  usageCountKnown?: boolean;
  line: number;
  /** Plain-text tokens.css declaration comment; absent from older engines. */
  description?: string;
}

export interface DesignStyleSourceWire {
  id: string;
  title: string;
  kind: string;
  path: string;
  status: "ready" | "warning" | "error";
  /** `action` says what resolves a message: "update" (the Update button) or
   * "agent" (Ask agent to fix). Absent on older engines. */
  messages: { level: "info" | "warning" | "error"; text: string; action?: "update" | "agent" }[];
  themes: string[];
  tokens: { name: string; value: string; themeValues: Record<string, string> }[];
  /** Style rules, font faces and keyframes; absent for Tailwind and from
   * older engines. */
  rules?: number;
  bytes: number;
  revision: string | null;
}

/** The default theme uses :root values and supplies the frame's theme ID when none is selected. */
export interface DesignThemeWire {
  id: string;
  label: string;
  base?: true;
}

export interface DesignTokenMutationWire {
  changed: boolean;
  document: {
    sourceVersion: string;
    themes: string[];
    tokens: DesignTokenWire[];
  };
}

export interface DesignFrameGeometryWire {
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
}

export interface DesignTextFrameSeedWire {
  kind: "text";
  nodeId: string;
  text: string;
  fixedSize: boolean;
  /** CSS typography properties written on the new text. */
  typography?: Record<string, string>;
}

/** Markup captured from a live page; the engine checks it like any HTML write
 * and places it inside the new frame's root. */
export interface DesignCaptureFrameSeedWire {
  kind: "capture";
  html: string;
}

export type DesignFrameSeedWire = DesignTextFrameSeedWire | DesignCaptureFrameSeedWire;

export interface DesignAssetWire {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedAt: number;
  dataUrl: string | null;
}

export interface DesignWorkspaceSnapshotWire {
  mutationCatalog?: DesignMutationCatalog;
  /** Page-scoped acknowledgement: every page's hash, descriptors of resent pages only. */
  pageCatalog?: DesignPageScopedCatalog;
  /** Renderer-owned projection, never an authored or persisted source version. */
  preparation?: {
    revision: string;
    epoch: number;
    descriptions: DesignFrameDescriptionWire[];
    current: string[];
    errors: Record<string, string>;
    /** Hashes of the pages this projection holds exactly as the engine confirmed them. */
    pageHashes?: DesignPageHashes;
    /** Pages kept from an earlier projection that the engine no longer matches. */
    stalePages?: string[];
    /** The next preparation must fetch lint rows for externally changed frames. */
    relint?: string[];
    /** Read lint separately when the write prepared a frame without it, or its
     * rows may be older than what lint reads. */
    lintPending?: string[];
    /** What lint read beside each frame's own sources at the last confirmation; every settled row was linted since. */
    lintInputs?: string;
  };
  /** Absent only on older engines and pre-migration boot snapshots. */
  directoryId?: string;
  directory?: string;
  /** Optional for older engines; normalized to a single legacy root page. */
  pages?: DesignPageSummary[];
  /** Host-local resource authority. Null on remote/srcDoc renderers. */
  protocolCapability: string | null;
  frames: DesignCanvasFrameWire[];
  tokens: DesignTokenWire[];
  tokenSourceVersion: string;
  /** Absent on older engines, which have no imported style sources. */
  styleSources?: DesignStyleSourceWire[];
  styleSourceErrors?: string[];
  /** Frames that choose their own style sources, with the sources each
   * receives. Absent from older engines; an unlisted frame receives all. */
  frameStyleSources?: Record<string, string[]>;
  /** Absent on older engines, whose default theme is always "Base". */
  themes?: DesignThemeWire[];
  assets: DesignAssetWire[];
  lint: DesignLintReportWire;
}

function validProtocolCapability(
  snapshot: DesignWorkspaceSnapshotWire | undefined,
): boolean {
  return (
    !!snapshot &&
    (snapshot.protocolCapability === null ||
      /^[a-f0-9]{64}$/.test(snapshot.protocolCapability))
  );
}

function validMutationSnapshot(snapshot: DesignWorkspaceSnapshotWire | undefined): boolean {
  return validProtocolCapability(snapshot) &&
    (snapshot?.mutationCatalog === undefined || isDesignWorkspaceSnapshotWire(snapshot));
}

export function isDesignWorkspaceSnapshotWire(
  value: unknown,
): value is DesignWorkspaceSnapshotWire {
  const snapshot = value as DesignWorkspaceSnapshotWire | undefined;
  if (!snapshot || !validProtocolCapability(snapshot)) return false;
  if (snapshot.pages !== undefined && !designPageCatalogSchema.safeParse(snapshot.pages).success) return false;
  if (snapshot.mutationCatalog !== undefined) {
    const catalog = designMutationCatalogSchema.safeParse(snapshot.mutationCatalog);
    if (!catalog.success || !snapshot.directoryId || !Array.isArray(snapshot.frames) || !snapshot.pages) return false;
    const descriptions = new Map(catalog.data.frames.map(frame => [frame.source, frame]));
    if (descriptions.size !== catalog.data.frames.length || new Set(catalog.data.frames.map(frame => frame.id)).size !== descriptions.size) return false;
    if (snapshot.frames.some(frame => {
      const description = descriptions.get(frame?.file);
      return !description || !designPreparedFrameSchema.safeParse(frame).success || frame.frameId !== description.id || frame.pageId !== description.pageId ||
        (frame.kind === "text" ? "text" : "html") !== description.kind ||
        (["title", "x", "y", "width", "height", "z"] as const).some(key => frame[key] !== description[key]);
    })) return false;
    const described = snapshot.pages.flatMap(page => page.frameFiles);
    if (described.length !== descriptions.size || described.some(file => !descriptions.has(file)) ||
      snapshot.pages.some(page => page.frameFiles.some((file, index) => {
        const description = descriptions.get(file);
        return !description || description.pageId !== page.id || description.order !== index || page.frameIds?.[index] !== description.id;
      }))) return false;
  }
  if (snapshot.pageCatalog !== undefined) {
    const catalog = designPageScopedCatalogSchema.safeParse(snapshot.pageCatalog);
    if (!catalog.success || !snapshot.directoryId || !Array.isArray(snapshot.frames) ||
      snapshot.pages !== undefined || snapshot.mutationCatalog !== undefined) return false;
    const descriptions = new Map(catalog.data.frames.map(frame => [frame.source, frame]));
    const resent = new Set(catalog.data.frames.map(frame => frame.pageId));
    const pages = new Set(catalog.data.pages.map(page => page.id));
    const files = new Set<string>();
    // A resent page is complete; check non-resent frames only when projecting their page.
    if (snapshot.frames.some(frame => {
      if (!designPreparedFrameSchema.safeParse(frame).success || files.has(frame.file) || !pages.has(frame.pageId!)) return true;
      files.add(frame.file);
      const description = descriptions.get(frame.file);
      if (!description) return resent.has(frame.pageId!);
      return frame.frameId !== description.id || frame.pageId !== description.pageId ||
        (frame.kind === "text" ? "text" : "html") !== description.kind ||
        (["title", "x", "y", "width", "height", "z"] as const).some(key => frame[key] !== description[key]);
    })) return false;
  }
  if (Object.hasOwn(snapshot, "nextCursor") || Object.hasOwn(snapshot, "coverage")) return false;
  if (snapshot.pages !== undefined) {
    const files = new Set<string>();
    const pageByFile = new Map(snapshot.pages.flatMap((page) => page.frameFiles.map((file) => [file, page] as const)));
    if (!Array.isArray(snapshot.frames) || snapshot.frames.some((frame) => {
      if (!frame || typeof frame.file !== "string" || files.has(frame.file)) return true;
      files.add(frame.file);
      const page = pageByFile.get(frame.file);
      return !page || (frame.pageId !== undefined && frame.pageId !== page.id);
    })) return false;
  }
  return (
    Array.isArray(snapshot.frames) &&
    Array.isArray(snapshot.tokens) &&
    Array.isArray(snapshot.assets) &&
    typeof snapshot.tokenSourceVersion === "string" &&
    typeof snapshot.lint?.workspacePath === "string" &&
    Array.isArray(snapshot.lint.checkedFiles) &&
    Array.isArray(snapshot.lint.violations) &&
    typeof snapshot.lint.healedOids === "number"
  );
}

export function normalizeDesignWorkspaceSnapshotPages(snapshot: DesignWorkspaceSnapshotWire): DesignWorkspaceSnapshotWire {
  return normalizeDesignPagesSnapshot(snapshot);
}

export interface DesignMutationResultWire {
  changed: boolean;
  frame: DesignFrameDocumentWire;
  lint: DesignLintReportWire;
}

export interface DesignFoundationRevisionWire {
  before: string;
  after: string;
}

export interface DesignMutationReplyWire {
  mutation: DesignMutationResultWire;
  snapshot: DesignWorkspaceSnapshotWire;
  /** If a legacy write omits authored lineage, refresh Foundation before the next transaction rather than guessing the revision. */
  foundationRevision?: DesignFoundationRevisionWire;
}

export interface DesignSelectionInputWire {
  frame: string;
  sourceVersion: string;
  /** Public MCP uses wall time, not the renderer's synthetic conflict version. */
  updatedAt: number;
  nodeIds: string[];
  breadcrumb: string[];
  rects: Array<{ x: number; y: number; width: number; height: number }>;
  keyComputedStyles: Record<string, string>;
}

export interface DesignScreenshotInputWire {
  frame: string;
  nodeId: string | null;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  data: string;
  width: number;
  height: number;
  scale: number;
  capturedAt: number;
  sourceVersion: string;
}

export interface DesignRuntimeWarningWire {
  ruleId:
    | "contrast"
    | "overflow"
    | "spacing-scale"
    | "audit-limit"
    | "layer-tree-limit";
  message: string;
  oid: string;
  fix: string;
}

export interface DesignFoundationOpenWire {
  summary: DesignDocumentSummary;
  foundation: {
    documentId: string;
    revision: string;
    manifest: DesignFoundationManifest;
    keyframes: DesignAuthoredKeyframes[];
  };
}

function validDesignKeyframes(
  value: unknown,
): value is DesignAuthoredKeyframes[] {
  if (!Array.isArray(value) || value.length > 128) return false;
  return value.every((definition: unknown) => {
    if (!definition || typeof definition !== "object") return false;
    const candidate = definition as {
      file?: unknown;
      name?: unknown;
      keyframes?: unknown;
    };
    if (
      typeof candidate.file !== "string" ||
      typeof candidate.name !== "string" ||
      !Array.isArray(candidate.keyframes) ||
      candidate.keyframes.length > 32
    ) {
      return false;
    }
    return candidate.keyframes.every((keyframe: unknown) => {
      if (!keyframe || typeof keyframe !== "object") return false;
      const frame = keyframe as { offset?: unknown; styles?: unknown };
      return (
        typeof frame.offset === "number" &&
        frame.offset >= 0 &&
        frame.offset <= 100 &&
        Boolean(frame.styles) &&
        typeof frame.styles === "object" &&
        !Array.isArray(frame.styles) &&
        Object.keys(frame.styles as object).length <= 64 &&
        Object.entries(frame.styles as Record<string, unknown>).every(
          ([property, style]) =>
            property.length > 0 &&
            property.length <= 128 &&
            typeof style === "string" &&
            style.length <= 2_048,
        )
      );
    });
  });
}

export interface DesignApiMutationReplyWire {
  result: DesignApiApplyResult | null;
  snapshot?: DesignWorkspaceSnapshotWire;
  /** Structural history can restore or delete a frame other than the one that owned focus. */
  historySelection?: string | null;
  /** Retain the removed frame's folder so the affected page can still be revealed. */
  historyFrame?: string;
  /** Catalog history can affect an empty page with no frame to identify it. */
  historyPageId?: string;
  /** Item history names the item only when it exists in the restored generation. */
  historyItemId?: string | null;
}

function designFoundationOpenReply(value: unknown): DesignFoundationOpenWire {
  const reply = value as Partial<DesignFoundationOpenWire> | null;
  const manifest = designFoundationManifestSchema.safeParse(
    reply?.foundation?.manifest,
  );
  if (
    !reply?.summary ||
    typeof reply.summary.documentId !== "string" ||
    typeof reply.summary.revision !== "string" ||
    typeof reply.summary.valid !== "boolean" ||
    !reply.summary.history ||
    typeof reply.summary.history.canUndo !== "boolean" ||
    typeof reply.summary.history.canRedo !== "boolean" ||
    !reply.foundation ||
    reply.foundation.documentId !== reply.summary.documentId ||
    reply.foundation.revision !== reply.summary.revision ||
    !manifest.success ||
    !validDesignKeyframes(reply.foundation.keyframes)
  ) {
    throw new Error("design.foundation.open: malformed engine response");
  }
  return {
    summary: reply.summary,
    foundation: {
      ...reply.foundation,
      manifest: manifest.data,
      keyframes: reply.foundation.keyframes,
    },
  };
}

function designApiMutationReply(
  value: unknown,
  operation: string,
  requireSnapshot: boolean,
): DesignApiMutationReplyWire {
  const reply = value as Partial<DesignApiMutationReplyWire> | null;
  if (
    !reply ||
    !("result" in reply) ||
    (reply.result !== null &&
      (typeof reply.result !== "object" ||
        typeof reply.result.revision !== "string" ||
        typeof reply.result.receipt?.status !== "string")) ||
    (reply.historySelection !== undefined &&
      reply.historySelection !== null &&
      typeof reply.historySelection !== "string") ||
    (reply.historyFrame !== undefined &&
      typeof reply.historyFrame !== "string") ||
    (reply.historyPageId !== undefined &&
      !designPageIdSchema.safeParse(reply.historyPageId).success) ||
    (reply.historyItemId !== undefined && reply.historyItemId !== null &&
      !isDesignCanvasItemId(reply.historyItemId)) ||
    (requireSnapshot &&
      (!reply.snapshot ||
        !validMutationSnapshot(reply.snapshot) ||
        !Array.isArray(reply.snapshot.frames)))
  ) {
    throw new Error(`${operation}: malformed engine response`);
  }
  return reply as DesignApiMutationReplyWire;
}

export async function bridgeDesignFoundationOpen(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string,
): Promise<DesignFoundationOpenWire> {
  return designFoundationOpenReply(
    await workspaceOp(bridge, "design.foundation.open", {
      workspaceId,
      frame,
    }),
  );
}

export async function bridgeDesignProvenance(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    frame: string;
    nodeId: string;
    property: string;
    expectedRevision?: string;
    computedValue?: string | null;
    matched?: DesignRuntimeMatchedDeclaration[];
  },
): Promise<DesignStyleProvenance> {
  const value = (await workspaceOp(bridge, "design.provenance", {
    workspaceId,
    ...input,
  })) as { provenance?: DesignStyleProvenance };
  if (
    !value?.provenance ||
    typeof value.provenance.nodeId !== "string" ||
    typeof value.provenance.property !== "string" ||
    typeof value.provenance.confidence !== "string" ||
    !Array.isArray(value.provenance.candidates)
  ) {
    throw new Error("design.provenance: malformed engine response");
  }
  return value.provenance;
}

export async function bridgeDesignApplyTransaction(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string,
  transaction: DesignTransaction,
  dryRun = false,
  movementGuard?: DesignMovementGuard,
): Promise<DesignApiMutationReplyWire> {
  const parsed = designTransactionSchema.parse(transaction);
  return designApiMutationReply(
    await workspaceOp(bridge, "design.transaction.apply", {
      workspaceId,
      frame,
      transaction: parsed,
      dryRun,
      ...(movementGuard ? { movementGuard } : {}),
      ...scopedMutationSnapshot(bridge, workspaceId),
    }),
    "design.transaction.apply",
    !dryRun,
  );
}

export async function bridgeDesignHistory(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string | null,
  direction: "undo" | "redo",
  expectedSourceVersions?: Record<string, string>,
): Promise<DesignApiMutationReplyWire> {
  return designApiMutationReply(
    await workspaceOp(bridge, `design.history.${direction}`, {
      workspaceId,
      ...(frame ? { frame } : {}),
      ...(expectedSourceVersions ? { expectedSourceVersions } : {}),
      ...scopedMutationSnapshot(bridge, workspaceId),
    }),
    `design.history.${direction}`,
    true,
  );
}

export async function bridgeDesignFrames(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<DesignFrameSummaryWire[]> {
  const result = (await workspaceOp(bridge, "design.frames", {
    workspaceId,
  })) as { frames?: DesignFrameSummaryWire[] };
  return Array.isArray(result?.frames) ? result.frames : [];
}

export async function bridgeDesignFrame(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string,
  depth = 4,
  /** The variant a main component frame shows; the generation is the source's. */
  variant?: string,
): Promise<DesignFrameDocumentWire> {
  const result = (await workspaceOp(bridge, "design.frame", {
    workspaceId,
    frame,
    depth,
    ...(variant ? { variant } : {}),
    ...(bridge.supportsEngineCapability?.(DESIGN_COMPONENT_IDENTITY_CAPABILITY, workspaceId) ? { [DESIGN_COMPONENT_IDENTITY_PARAM]: true } : {}),
  })) as { frame?: DesignFrameDocumentWire };
  if (!result?.frame || typeof result.frame.file !== "string") {
    throw new Error("design.frame: malformed engine response");
  }
  return result.frame;
}

export async function bridgeDesignSnapshot(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<DesignWorkspaceSnapshotWire> {
  const result = (await workspaceOp(
    bridge,
    "design.snapshot",
    { workspaceId, ...(bridge.supportsEngineCapability?.(DESIGN_COMPONENT_IDENTITY_CAPABILITY, workspaceId) ? { [DESIGN_COMPONENT_IDENTITY_PARAM]: true } : {}) },
    DESIGN_AGGREGATE_READ_TIMEOUT_MS,
  )) as { snapshot?: DesignWorkspaceSnapshotWire };
  if (!isDesignWorkspaceSnapshotWire(result?.snapshot)) {
    throw new Error("design.snapshot: malformed engine response");
  }
  return normalizeDesignWorkspaceSnapshotPages(result.snapshot);
}

function designMutationReply(
  result: unknown,
  operation: string,
): DesignMutationReplyWire {
  const reply = result as Partial<DesignMutationReplyWire> | null;
  const revision = reply?.foundationRevision;
  if (
    !reply?.mutation ||
    typeof reply.mutation.changed !== "boolean" ||
    typeof reply.mutation.frame?.file !== "string" ||
    !reply.snapshot ||
    !validMutationSnapshot(reply.snapshot) ||
    !Array.isArray(reply.snapshot.frames) ||
    !Array.isArray(reply.snapshot.assets) ||
    typeof reply.snapshot.tokenSourceVersion !== "string" ||
    (revision !== undefined &&
      (typeof revision.before !== "string" ||
        typeof revision.after !== "string"))
  ) {
    throw new Error(`${operation}: malformed engine response`);
  }
  return reply as DesignMutationReplyWire;
}

/** Preview renders saved source; stale replies name the actual saved version. */
export async function bridgeDesignPreview(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    directoryId: string;
    frame: string;
    sourceVersion: string;
    theme: string | null;
    maxDimension: number;
  },
  options: { signal?: AbortSignal; priority?: DesignCapturePriority; /** Producer retains admission through PNG re-encoding. */ admitted?: boolean } = {},
): Promise<DesignPreviewReply> {
  const work = (signal: AbortSignal) => runDesignPreviewJob(bridge, workspaceId, input.directoryId, "design.preview", input,
    DESIGN_PREVIEW_JOB_TIMEOUT_MS, DESIGN_CAPTURE_TIMEOUT_MS + 15_000, signal, (result) => {
      const reply = designPreviewReplySchema.safeParse(result);
      if (!reply.success) throw new Error("design.preview: malformed engine response");
      return reply.data;
    });
  return options.admitted
    ? work(options.signal ?? new AbortController().signal)
    : designCaptureScheduler.schedule(JSON.stringify(["native", workspaceId, input]), options.priority ?? "visible", work, options.signal);
}

/** Release capture admission only on a terminal job reply or confirmed cancellation on the same live connection. */
async function runDesignPreviewJob<T>(
  bridge: RuntimeClient,
  workspaceId: string,
  directoryId: string,
  op: "design.preview" | "design.thumbnails.render" | "design.recordings.render",
  params: Record<string, unknown>,
  jobTimeoutMs: number,
  requestTimeoutMs: number,
  signal: AbortSignal,
  parse: (result: unknown) => T,
): Promise<T> {
  const cancellable = bridge.supportsEngineCapability?.(DESIGN_PREVIEW_JOBS_CAPABILITY, workspaceId) === true;
  // A cloud machine draws its own pictures and stops them when its socket closes: nothing of theirs is left on this device to confirm.
  const elsewhere = isCloudWorkspace(workspaceId);
  const jobId = cancellable ? crypto.randomUUID() : undefined;
  const deadline = Date.now() + jobTimeoutMs;
  let terminal = false;
  let lostConnection = false;
  const offStatus = elsewhere ? undefined : bridge.onStatusChange?.((status) => {
    if (status !== "connected") lostConnection = true;
  });
  let cancellation: Promise<void> | undefined;
  const cancel = () => {
    if (cancellation) return;
    // A new socket may see no job while the original drains; only original-socket settlement proves cleanup.
    cancellation = !jobId || lostConnection
      ? Promise.reject(new DesignCaptureCleanupUnconfirmedError())
      : rawWorkspaceOp(bridge, "design.preview.cancel", {
      workspaceId, directoryId, jobId, deadline,
    }, DESIGN_CAPTURE_TIMEOUT_MS + 15_000).then((result) => {
      if (lostConnection || (result as { settled?: unknown })?.settled !== true) throw new DesignCaptureCleanupUnconfirmedError();
    });
    // Observe cancellation failure immediately while awaiting the original job.
    void cancellation.catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let outcome: { reply: T } | { error: unknown };
  try {
    signal.throwIfAborted();
    const result = await rawWorkspaceOp(bridge, op, { workspaceId, ...params, ...(jobId ? { jobId, deadline } : {}) },
      requestTimeoutMs);
    terminal = true;
    signal.throwIfAborted();
    outcome = { reply: parse(result) };
  } catch (error) {
    cancel();
    outcome = { error };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  try { await cancellation; }
  catch {
    if (!terminal && !elsewhere) {
      designCaptureScheduler.quarantine();
      throw Object.assign(new DesignCaptureCleanupUnconfirmedError(), "error" in outcome ? { cause: outcome.error } : {});
    }
  } finally { offStatus?.(); }
  if ("error" in outcome) throw outcome.error;
  return outcome.reply;
}

/** A batch frame whose saved source moved on returns stale instead of rendering the wrong generation. */
export async function bridgeDesignThumbnailsRender(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    directoryId: string;
    theme: string | null;
    colorScheme: "light" | "dark";
    maxDimension: number;
    frames: ReadonlyArray<{ file: string; sourceVersion: string }>;
  },
  options: { signal?: AbortSignal } = {},
): Promise<DesignThumbnailsReply> {
  return runDesignPreviewJob(bridge, workspaceId, input.directoryId, "design.thumbnails.render",
    { ...input, frames: input.frames.map(({ file, sourceVersion }) => ({ file, sourceVersion })) },
    // The job deadline must fit the engine's admitted preview window.
    DESIGN_PREVIEW_JOB_TIMEOUT_MS, DESIGN_PREVIEW_JOB_TIMEOUT_MS + 15_000,
    options.signal ?? new AbortController().signal, (result) => {
      const reply = designThumbnailsReplySchema.safeParse(result);
      if (!reply.success) throw new Error("design.thumbnails.render: malformed engine response");
      return reply.data;
    });
}

const LOCAL_RECORDINGS_ONLY = "Design recordings are available in Local workspaces only.";
const DESIGN_RECORDINGS_READ_TIMEOUT_MS = 30_000;

/** Local recording jobs omit chunks the renderer already has by content identity. */
export async function bridgeDesignRecordingsRender(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    directoryId: string;
    theme: string | null;
    colorScheme?: "light" | "dark";
    frames: ReadonlyArray<{ file: string; sourceVersion: string }>;
    knownChunks: readonly string[];
  },
  options: { signal?: AbortSignal } = {},
): Promise<DesignRecordingsReply> {
  if (isCloudWorkspace(workspaceId)) throw new Error(LOCAL_RECORDINGS_ONLY);
  return runDesignPreviewJob(bridge, workspaceId, input.directoryId, "design.recordings.render",
    { directoryId: input.directoryId, theme: input.theme, ...recordingsColorScheme(bridge, workspaceId, input.colorScheme),
      frames: input.frames.map(({ file, sourceVersion }) => ({ file, sourceVersion })),
      ...(input.knownChunks.length ? { knownChunks: [...input.knownChunks] } : {}) },
    DESIGN_PREVIEW_JOB_TIMEOUT_MS, DESIGN_PREVIEW_JOB_TIMEOUT_MS + 15_000,
    options.signal ?? new AbortController().signal, (result) => {
      const reply = designRecordingsReplySchema.safeParse(result);
      if (!reply.success) throw new Error("design.recordings.render: malformed engine response");
      return reply.data;
    });
}

/** Legacy engines record light and reject an unnegotiated colorScheme field. */
function recordingsColorScheme(bridge: RuntimeClient, workspaceId: string, colorScheme: "light" | "dark" | undefined) {
  return colorScheme && bridge.supportsEngineCapability?.(DESIGN_RECORDINGS_COLOR_SCHEME_CAPABILITY, workspaceId) ? { colorScheme } : {};
}

/** Without a requested version, use the newest stored recording; this lookup never records. */
export async function bridgeDesignRecordingsRead(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    directoryId: string;
    theme: string | null;
    colorScheme?: "light" | "dark";
    frames: ReadonlyArray<{ file: string; sourceVersion?: string }>;
    knownChunks: readonly string[];
  },
  options: { signal?: AbortSignal } = {},
): Promise<DesignRecordingsReadReply> {
  if (isCloudWorkspace(workspaceId)) throw new Error(LOCAL_RECORDINGS_ONLY);
  options.signal?.throwIfAborted();
  const result = await rawWorkspaceOp(bridge, "design.recordings.read", {
    workspaceId, directoryId: input.directoryId, theme: input.theme, ...recordingsColorScheme(bridge, workspaceId, input.colorScheme),
    frames: input.frames.map(({ file, sourceVersion }) => (sourceVersion ? { file, sourceVersion } : { file })),
    ...(input.knownChunks.length ? { knownChunks: [...input.knownChunks] } : {}),
    // An engine without it rejects the field: its request schema is strict.
    ...(bridge.supportsEngineCapability?.(DESIGN_RECORDINGS_READ_FAILURES_CAPABILITY, workspaceId) ? { withFailures: true } : {}),
  }, DESIGN_RECORDINGS_READ_TIMEOUT_MS);
  // A stored lookup cannot be cancelled; a reply nobody waits for is dropped.
  options.signal?.throwIfAborted();
  const reply = designRecordingsReadReplySchema.safeParse(result);
  if (!reply.success) throw new Error("design.recordings.read: malformed engine response");
  return reply.data;
}

export async function bridgeDesignTokens(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<DesignTokenWire[]> {
  const result = (await workspaceOp(bridge, "design.tokens", {
    workspaceId,
  })) as { tokens?: DesignTokenWire[] };
  return Array.isArray(result?.tokens) ? result.tokens : [];
}

export async function bridgeDesignUpdateToken(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    frame: string;
    name: string;
    theme: string | null;
    value: string;
    sourceVersion: string;
  },
): Promise<{
  mutation: DesignTokenMutationWire;
  snapshot: DesignWorkspaceSnapshotWire;
  foundationRevision?: DesignFoundationRevisionWire;
}> {
  const result = (await workspaceOp(bridge, "design.token.update", {
    workspaceId,
    ...input,
  })) as {
    mutation?: DesignTokenMutationWire;
    snapshot?: DesignWorkspaceSnapshotWire;
    foundationRevision?: DesignFoundationRevisionWire;
  };
  const revision = result.foundationRevision;
  if (
    !result.mutation ||
    typeof result.mutation.changed !== "boolean" ||
    !result.snapshot ||
    !validProtocolCapability(result.snapshot) ||
    !Array.isArray(result.snapshot.tokens) ||
    typeof result.snapshot.tokenSourceVersion !== "string" ||
    (revision !== undefined &&
      (typeof revision.before !== "string" ||
        typeof revision.after !== "string"))
  ) {
    throw new Error("design.token.update: malformed engine response");
  }
  return {
    mutation: result.mutation,
    snapshot: result.snapshot,
    ...(revision ? { foundationRevision: revision } : {}),
  };
}

export async function bridgeDesignLint(
  bridge: RuntimeClient,
  workspaceId: string,
  frame?: string,
): Promise<DesignLintReportWire> {
  const result = (await workspaceOp(bridge, "design.lint", {
    workspaceId,
    ...(frame ? { frame } : {}),
  })) as { report?: DesignLintReportWire };
  if (!result?.report || !Array.isArray(result.report.violations)) {
    throw new Error("design.lint: malformed engine response");
  }
  return result.report;
}

export async function bridgeDesignSetSelection(
  bridge: RuntimeClient,
  workspaceId: string,
  selection: DesignSelectionInputWire | null,
  selectionVersion: number,
): Promise<void> {
  await workspaceOp(bridge, "design.selection.set", {
    workspaceId,
    selectionVersion,
    ...(selection ?? {}),
  });
}

export async function bridgeDesignSetScreenshot(
  bridge: RuntimeClient,
  workspaceId: string,
  screenshot: DesignScreenshotInputWire,
): Promise<void> {
  await workspaceOp(bridge, "design.screenshot.set", {
    workspaceId,
    ...screenshot,
  });
}

/** Opening Design enables this person's style builds; leaving starts their idle timer. */
export async function bridgeDesignStyleBuildPresence(
  bridge: RuntimeClient,
  workspaceId: string,
  present: boolean,
): Promise<void> {
  await workspaceOp(bridge, "design.styleBuilds.presence", {
    workspaceId,
    present,
  });
}

/** Update forces imported-source builds; the caller must then refresh the snapshot. */
export async function bridgeDesignRefreshStyles(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<void> {
  await workspaceOp(bridge, "design.styles.refresh", { workspaceId });
}

export async function bridgeDesignSetRuntimeAudit(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    frame: string;
    sourceVersion: string;
    warnings: DesignRuntimeWarningWire[];
  },
): Promise<{ sourceVersion: string; violations: DesignLintViolationWire[] } | undefined> {
  const result = await workspaceOp(bridge, "design.runtime.audit", {
    workspaceId,
    ...input,
  }) as { sourceVersion?: unknown; violations?: DesignLintViolationWire[] };
  if (result?.sourceVersion === undefined && result?.violations === undefined) return;
  if (result.sourceVersion !== input.sourceVersion || !Array.isArray(result.violations) || result.violations.length > 128 ||
    result.violations.some((row) => !row || row.file !== input.frame || row.severity !== "warning" ||
      !["contrast", "overflow", "spacing-scale", "audit-limit", "layer-tree-limit"].includes(row.ruleId) || typeof row.message !== "string" ||
      !Number.isSafeInteger(row.line) || row.line < 1 || !Number.isSafeInteger(row.column) || row.column < 1 ||
      (row.oid !== undefined && typeof row.oid !== "string") || (row.fix !== undefined && typeof row.fix !== "string")))
    throw new Error("design.runtime.audit: malformed engine response");
  return { sourceVersion: input.sourceVersion, violations: result.violations };
}

export interface DesignPageMutationReplyWire {
  page: DesignPageSummary;
  snapshot: DesignWorkspaceSnapshotWire;
}

function designPageMutationReply(value: unknown, operation: string): DesignPageMutationReplyWire {
  const result = value as Partial<DesignPageMutationReplyWire> | null;
  const snapshot = result?.snapshot;
  if (!result?.page || !snapshot?.pages || !isDesignWorkspaceSnapshotWire(snapshot))
    throw new Error(`${operation}: malformed engine response`);
  const page = snapshot.pages.find(page => page.id === result.page!.id);
  if (!page || page.title !== result.page.title || page.folder !== result.page.folder ||
    !Array.isArray(result.page.frameFiles) || page.frameFiles.length !== result.page.frameFiles.length ||
    page.frameFiles.some((file, index) => file !== result.page!.frameFiles[index]))
    throw new Error(`${operation}: malformed engine response`);
  return { page, snapshot: normalizeDesignWorkspaceSnapshotPages(snapshot) };
}

export async function bridgeDesignCreatePage(bridge: RuntimeClient, workspaceId: string, title?: string): Promise<DesignPageMutationReplyWire> {
  return designPageMutationReply(await workspaceOp(bridge, "design.page.create", {
    workspaceId, ...(title !== undefined ? { title } : {}), ...catalogMutationSnapshot(bridge, workspaceId),
  }), "design.page.create");
}

export async function bridgeDesignRenamePage(bridge: RuntimeClient, workspaceId: string, pageId: string, title: string): Promise<DesignPageMutationReplyWire> {
  return designPageMutationReply(await workspaceOp(bridge, "design.page.rename", {
    workspaceId, pageId, title, ...catalogMutationSnapshot(bridge, workspaceId),
  }), "design.page.rename");
}

export interface DesignCanvasItemReplyWire {
  itemId?: string;
  snapshot: DesignWorkspaceSnapshotWire;
}

function designCanvasItemReply(value: unknown, operation: string, pageId: string): DesignCanvasItemReplyWire {
  const result = value as { item?: { id?: unknown }; snapshot?: DesignWorkspaceSnapshotWire } | null;
  const snapshot = result?.snapshot;
  const page = snapshot?.pages?.find((candidate) => candidate.id === pageId);
  if (!snapshot || !page || !isDesignWorkspaceSnapshotWire(snapshot))
    throw new Error(`${operation}: malformed engine response`);
  const itemId = result?.item?.id;
  if (itemId !== undefined && (typeof itemId !== "string" || !page.items?.some((item) => item.id === itemId)))
    throw new Error(`${operation}: malformed engine response`);
  return { ...(itemId !== undefined ? { itemId } : {}), snapshot: normalizeDesignWorkspaceSnapshotPages(snapshot) };
}

/** Omitting the ID creates a canvas item rather than replacing one. */
export async function bridgeDesignPutCanvasItem(bridge: RuntimeClient, workspaceId: string, pageId: string,
  item: DesignCanvasItemInput): Promise<DesignCanvasItemReplyWire> {
  return designCanvasItemReply(await workspaceOp(bridge, "design.canvas.item.put", {
    workspaceId, pageId, item, ...catalogMutationSnapshot(bridge, workspaceId),
  }),
    "design.canvas.item.put", pageId);
}

export async function bridgeDesignDeleteCanvasItem(bridge: RuntimeClient, workspaceId: string, pageId: string,
  itemId: string): Promise<DesignCanvasItemReplyWire> {
  return designCanvasItemReply(await workspaceOp(bridge, "design.canvas.item.delete", {
    workspaceId, pageId, itemId, ...catalogMutationSnapshot(bridge, workspaceId),
  }),
    "design.canvas.item.delete", pageId);
}

export async function bridgeDesignUpdateTheme(
  bridge: RuntimeClient,
  workspaceId: string,
  theme: { id: string; label: string; base?: boolean },
): Promise<{ themes: DesignThemeWire[]; snapshot: DesignWorkspaceSnapshotWire }> {
  const result = await workspaceOp(bridge, "design.themes.update", {
    workspaceId, theme, ...componentIdentityMutationSnapshot(bridge, workspaceId),
  }) as {
    themes?: DesignThemeWire[]; snapshot?: DesignWorkspaceSnapshotWire;
  } | null;
  if (!Array.isArray(result?.themes) || !result.snapshot || !isDesignWorkspaceSnapshotWire(result.snapshot))
    throw new Error("design.themes.update: malformed engine response");
  return { themes: result.themes, snapshot: normalizeDesignWorkspaceSnapshotPages(result.snapshot) };
}

export async function bridgeDesignMoveComponent(
  bridge: RuntimeClient,
  workspaceId: string,
  component: string,
  pageId?: string,
): Promise<{ frame: { file: string; pageId: string; title: string; component: string }; snapshot: DesignWorkspaceSnapshotWire }> {
  const result = await workspaceOp(bridge, "design.component.move", {
    workspaceId, component, ...(pageId ? { pageId } : {}), ...componentIdentityMutationSnapshot(bridge, workspaceId),
  }) as {
    frame?: { file?: unknown; pageId?: unknown; title?: unknown; component?: unknown }; snapshot?: DesignWorkspaceSnapshotWire;
  } | null;
  const frame = result?.frame;
  const snapshot = result?.snapshot;
  if (!frame || typeof frame.file !== "string" || typeof frame.pageId !== "string" || typeof frame.title !== "string" ||
    frame.component !== component || !snapshot?.pages || !isDesignWorkspaceSnapshotWire(snapshot) ||
    !snapshot.pages.some((page) => page.id === frame.pageId && page.frameFiles.includes(frame.file as string)))
    throw new Error("design.component.move: malformed engine response");
  return {
    frame: { file: frame.file, pageId: frame.pageId, title: frame.title, component },
    snapshot: normalizeDesignWorkspaceSnapshotPages(snapshot),
  };
}

export async function bridgeDesignDeletePage(bridge: RuntimeClient, workspaceId: string, pageId: string, expectedFrameIds: readonly string[]): Promise<{
  deleted: { pageId: string };
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  const result = await workspaceOp(bridge, "design.page.delete", {
    workspaceId, pageId, expectedFrameIds, ...catalogMutationSnapshot(bridge, workspaceId),
  }) as {
    deleted?: { pageId: string }; snapshot?: DesignWorkspaceSnapshotWire;
  } | null;
  if (result?.deleted?.pageId !== pageId || !result.snapshot?.pages ||
    !isDesignWorkspaceSnapshotWire(result.snapshot) || result.snapshot.pages.some(page => page.id === pageId))
    throw new Error("design.page.delete: malformed engine response");
  return { deleted: result.deleted, snapshot: normalizeDesignWorkspaceSnapshotPages(result.snapshot) };
}

export async function bridgeDesignSelectPage(bridge: RuntimeClient, workspaceId: string, directoryId: string, pageId: string): Promise<void> {
  // This hint captures its owner; a newer mutation binding must not retarget it.
  const result = await rawWorkspaceOp(bridge, "design.page.select", { workspaceId, directoryId, pageId }) as { ok?: boolean } | null;
  if (result?.ok !== true) throw new Error("design.page.select: malformed engine response");
}

export async function bridgeDesignCreateFrame(
  bridge: RuntimeClient,
  workspaceId: string,
  title?: string,
  geometry?: DesignFrameGeometryWire,
  seed?: DesignFrameSeedWire,
  pageId?: string,
): Promise<{
  frame: DesignFrameSummaryWire;
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  const result = (await workspaceOp(bridge, "design.frame.create", {
    workspaceId,
    ...scopedMutationSnapshot(bridge, workspaceId),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(title ? { title } : {}),
    ...(geometry ? geometry : {}),
    ...(seed?.kind === "capture"
      ? { kind: "capture", html: seed.html }
      : seed
      ? {
          kind: seed.kind,
          textNodeId: seed.nodeId,
          text: seed.text,
          textFixedSize: seed.fixedSize,
          ...(seed.typography && Object.keys(seed.typography).length ? { textTypography: seed.typography } : {}),
        }
      : {}),
  })) as {
    frame?: DesignFrameSummaryWire;
    snapshot?: DesignWorkspaceSnapshotWire;
  };
  if (
    !result?.frame ||
    typeof result.frame.file !== "string" ||
    !result.snapshot ||
    !validMutationSnapshot(result.snapshot)
  ) {
    throw new Error("design.frame.create: malformed engine response");
  }
  return { frame: result.frame, snapshot: result.snapshot };
}

export async function bridgeDesignRenameFrame(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string,
  title: string,
): Promise<{
  frame: DesignFrameSummaryWire;
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  const result = (await workspaceOp(bridge, "design.frame.rename", {
    workspaceId,
    frame,
    title,
    ...scopedMutationSnapshot(bridge, workspaceId),
  })) as {
    frame?: DesignFrameSummaryWire;
    snapshot?: DesignWorkspaceSnapshotWire;
  };
  if (
    !result?.frame ||
    typeof result.frame.file !== "string" ||
    !result.snapshot ||
    !validProtocolCapability(result.snapshot)
  ) {
    throw new Error("design.frame.rename: malformed engine response");
  }
  return { frame: result.frame, snapshot: result.snapshot };
}

export async function bridgeDesignUpdateCanvas(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string,
  geometry: DesignFrameGeometryWire,
): Promise<{
  geometry: DesignFrameGeometryWire;
  snapshot: DesignWorkspaceSnapshotWire;
  foundationRevision?: DesignFoundationRevisionWire;
}> {
  const result = (await workspaceOp(bridge, "design.canvas.update", {
    workspaceId,
    frame,
    ...geometry,
    ...scopedMutationSnapshot(bridge, workspaceId),
  })) as {
    geometry?: DesignFrameGeometryWire;
    snapshot?: DesignWorkspaceSnapshotWire;
    foundationRevision?: DesignFoundationRevisionWire;
  };
  const revision = result.foundationRevision;
  if (
    !result?.geometry ||
    typeof result.geometry.x !== "number" ||
    !result.snapshot ||
    !validMutationSnapshot(result.snapshot) ||
    (revision !== undefined &&
      (typeof revision.before !== "string" ||
        typeof revision.after !== "string"))
  ) {
    throw new Error("design.canvas.update: malformed engine response");
  }
  return {
    geometry: result.geometry,
    snapshot: result.snapshot,
    ...(revision ? { foundationRevision: revision } : {}),
  };
}

/** Multi-frame moves form one undo step and carry the geometry against which each was measured. */
export async function bridgeDesignMoveFrames(
  bridge: RuntimeClient,
  workspaceId: string,
  moves: readonly {
    frame: string;
    from: DesignFrameGeometryWire;
    to: DesignFrameGeometryWire;
  }[],
): Promise<DesignWorkspaceSnapshotWire> {
  const result = (await workspaceOp(bridge, "design.frames.move", {
    workspaceId,
    moves,
    ...scopedMutationSnapshot(bridge, workspaceId),
  })) as { snapshot?: DesignWorkspaceSnapshotWire };
  if (!result?.snapshot || !isDesignWorkspaceSnapshotWire(result.snapshot))
    throw new Error("design.frames.move: malformed engine response");
  return normalizeDesignWorkspaceSnapshotPages(result.snapshot);
}

/** Cut removes its source only where the engine can paste it back. */
export function designCutPasteSupported(bridge: RuntimeClient, workspaceId: string): boolean {
  return bridge.supportsEngineCapability?.(DESIGN_CUT_PASTE_CAPABILITY, workspaceId) === true;
}

export async function bridgeDesignDuplicateFrame(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string,
  pageId?: string,
  placement?: { sourceVersion?: string; geometry?: DesignFrameGeometryWire; componentCopy?: DesignComponentCopy; cutSource?: string; cutFrameId?: string; cutTitle?: string; cutKind?: DesignFrameSummaryWire["kind"] },
): Promise<{
  frame: DesignFrameSummaryWire;
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  if (placement?.componentCopy && !bridge.supportsEngineCapability?.(DESIGN_LINKED_COMPONENT_COPY_CAPABILITY, workspaceId))
    throw new Error("Update the Local engine to duplicate this component as a linked instance.");
  if (placement?.geometry && !bridge.supportsEngineCapability?.(DESIGN_COPY_PLACEMENT_CAPABILITY, workspaceId))
    throw new Error("Update the Local engine to copy frames at the pointer.");
  if (placement?.cutSource !== undefined && !designCutPasteSupported(bridge, workspaceId))
    throw new Error("Update the Local engine to paste a cut frame.");
  const result = (await workspaceOp(bridge, "design.frame.duplicate", {
    workspaceId,
    frame,
    ...(pageId !== undefined ? { pageId } : {}),
    ...placement,
    ...scopedMutationSnapshot(bridge, workspaceId),
  })) as {
    frame?: DesignFrameSummaryWire;
    snapshot?: DesignWorkspaceSnapshotWire;
  };
  if (
    !result.frame ||
    !result.snapshot ||
    !validMutationSnapshot(result.snapshot)
  ) {
    throw new Error("design.frame.duplicate: malformed engine response");
  }
  return { frame: result.frame, snapshot: result.snapshot };
}

/** A main component frame the engine kept because other frames place it. */
export interface DesignFrameInUseWire {
  inUse: { component: string; title: string; instances: number; frames: number };
}

const validFrameInUse = (value: unknown): value is DesignFrameInUseWire["inUse"] => {
  const usage = value as Partial<DesignFrameInUseWire["inUse"]> | null;
  return !!usage && typeof usage.component === "string" && typeof usage.title === "string" &&
    Number.isInteger(usage.instances) && Number.isInteger(usage.frames);
};

export async function bridgeDesignDeleteFrame(
  bridge: RuntimeClient,
  workspaceId: string,
  frame: string,
  options?: { ifUnused?: boolean },
): Promise<{
  deleted: { file: string };
  snapshot: DesignWorkspaceSnapshotWire;
} | DesignFrameInUseWire> {
  const result = (await workspaceOp(bridge, "design.frame.delete", {
    workspaceId,
    frame,
    ...(options?.ifUnused ? { ifUnused: true } : {}),
    ...scopedMutationSnapshot(bridge, workspaceId),
  })) as {
    deleted?: { file: string };
    snapshot?: DesignWorkspaceSnapshotWire;
    inUse?: unknown;
  };
  if (options?.ifUnused && result.inUse !== undefined) {
    if (!validFrameInUse(result.inUse)) throw new Error("design.frame.delete: malformed engine response");
    return { inUse: result.inUse };
  }
  if (
    !result.deleted ||
    !result.snapshot ||
    !validMutationSnapshot(result.snapshot)
  ) {
    throw new Error("design.frame.delete: malformed engine response");
  }
  return { deleted: result.deleted, snapshot: result.snapshot };
}

export interface DesignNodeTransferInput {
  frame: string;
  pageId?: string;
  sourceVersion: string;
  nodeId: string;
  duplicateNodeId?: string;
  /** The source frame as a cut captured it, before the cut removed the layer. */
  cutSource?: string;
  componentCopy?: DesignComponentCopy;
  destinationFrame?: string;
  destinationSourceVersion?: string;
  parentId?: string;
  beforeId?: string | null;
  styles?: Record<string, string | null>;
  relocation?: DesignRelocation;
  movementGuard?: DesignMovementGuard;
  destinationMovementGuard?: DesignMovementGuard;
  /** Makes a static destination parent positioned in the same move. */
  parentStyles?: { position: "relative" };
  /** A whole body-rooted frame's body background, kept on its new layer. */
  frameBackground?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
}

export async function bridgeDesignTransferNode(
  bridge: RuntimeClient,
  workspaceId: string,
  input: DesignNodeTransferInput,
): Promise<{
  frame: string;
  nodeId: string;
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  if (input.componentCopy && !bridge.supportsEngineCapability?.(DESIGN_LINKED_COMPONENT_COPY_CAPABILITY, workspaceId))
    throw new Error("Update the Local engine to duplicate this component as a linked instance.");
  if (input.duplicateNodeId !== undefined && !bridge.supportsEngineCapability?.(DESIGN_COPY_PLACEMENT_CAPABILITY, workspaceId))
    throw new Error("Update the Local engine to copy layers between frames.");
  if (input.cutSource !== undefined && !designCutPasteSupported(bridge, workspaceId))
    throw new Error("Update the Local engine to paste a cut layer.");
  const value = (await workspaceOp(bridge, "design.node.transfer", {
    workspaceId,
    ...input,
    ...scopedMutationSnapshot(bridge, workspaceId),
  })) as {
    frame?: string;
    nodeId?: string;
    snapshot?: DesignWorkspaceSnapshotWire;
  };
  if (
    typeof value.frame !== "string" ||
    typeof value.nodeId !== "string" ||
    !isDesignWorkspaceSnapshotWire(value.snapshot)
  )
    throw new Error("Invalid layer transfer response.");
  return { frame: value.frame, nodeId: value.nodeId, snapshot: value.snapshot };
}

let knownPagesReader: ((workspaceId: string) => DesignPageHashes | undefined) | undefined;
/** Send only the page hashes proven by the retained engine projection. */
export function setDesignKnownPagesReader(reader: typeof knownPagesReader): void {
  knownPagesReader = reader;
}

function componentIdentityMutationSnapshot(bridge: RuntimeClient, workspaceId: string) {
  if (!bridge.supportsEngineCapability?.(DESIGN_COMPONENT_IDENTITY_CAPABILITY, workspaceId)) return {};
  return { [DESIGN_COMPONENT_IDENTITY_PARAM]: true };
}

/** For a write to pages or to what stands beside their frames: the reply lists every page. */
function catalogMutationSnapshot(bridge: RuntimeClient, workspaceId: string) {
  return { ...(bridge.supportsEngineCapability?.(DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, workspaceId) ? { snapshotMode: "scoped" } : {}),
    ...componentIdentityMutationSnapshot(bridge, workspaceId) };
}

function scopedMutationSnapshot(bridge: RuntimeClient, workspaceId: string) {
  const catalog = catalogMutationSnapshot(bridge, workspaceId);
  const knownPages = catalog.snapshotMode && bridge.supportsEngineCapability(DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY, workspaceId)
    ? knownPagesReader?.(workspaceId) : undefined;
  return { ...catalog, ...(knownPages ? { knownPages } : {}) };
}

export async function bridgeDesignUpdateStyles(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    frame: string;
    nodeId: string;
    sourceVersion: string;
    styles: Record<string, string | null>;
  },
): Promise<DesignMutationReplyWire> {
  return designMutationReply(
    await workspaceOp(bridge, "design.node.styles", {
      workspaceId,
      ...input,
      ...scopedMutationSnapshot(bridge, workspaceId),
    }),
    "design.node.styles",
  );
}

export async function bridgeDesignSetText(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    frame: string;
    nodeId: string;
    sourceVersion: string;
    text: string;
  },
): Promise<DesignMutationReplyWire> {
  return designMutationReply(
    await workspaceOp(bridge, "design.node.text", {
      workspaceId,
      ...input,
      ...scopedMutationSnapshot(bridge, workspaceId),
    }),
    "design.node.text",
  );
}

export async function bridgeDesignWriteHtml(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    frame: string;
    nodeId: string;
    sourceVersion: string;
    html: string;
    mode: "append" | "replace-inner";
  },
): Promise<DesignMutationReplyWire> {
  return designMutationReply(
    await workspaceOp(bridge, "design.node.html", {
      workspaceId,
      ...input,
      ...scopedMutationSnapshot(bridge, workspaceId),
    }),
    "design.node.html",
  );
}

export async function bridgeDesignInsertAsset(
  bridge: RuntimeClient,
  workspaceId: string,
  input: {
    frame: string;
    sourceVersion: string;
    assetPath: string;
    x: number;
    y: number;
  },
): Promise<DesignMutationReplyWire> {
  return designMutationReply(
    await workspaceOp(bridge, "design.asset.insert", {
      workspaceId,
      ...input,
      ...scopedMutationSnapshot(bridge, workspaceId),
    }),
    "design.asset.insert",
  );
}

export async function bridgeDesignStage(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<{ ok: true }> {
  return (await workspaceOp(bridge, "design.stage", {
    workspaceId,
  })) as { ok: true };
}

export async function bridgeDesignSave(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<{ ok: true }> {
  return (await workspaceOp(bridge, "design.save", {
    workspaceId,
  })) as { ok: true };
}

export async function bridgeDesignCommit(
  bridge: RuntimeClient,
  workspaceId: string,
  message?: string,
): Promise<{ sha: string; branch: string }> {
  return (await workspaceOp(bridge, "design.commit", {
    workspaceId,
    ...(message ? { message } : {}),
  })) as { sha: string; branch: string };
}

/** Discovery accepts a workspace ID or known repo root; registered folders and the resolved preference are separate. */
export interface DesignDirectoryListingWire {
  /** Stable identities from this checkout's tracked registry. */
  directoryIds?: Record<string, string>;
  /** Discovery includes HEAD, staged, and registry-backed folders, not just legacy markers. */
  directories: string[];
  /** The resolved `[design] directory` pointer ("Zeros Design" when unset). */
  pointer: string;
  /** Folders that were hidden, which can be brought back; an older engine leaves them out. */
  hidden?: string[];
  /** The folder the engine currently treats as active for this checkout. */
  active: string;
  /** On entry, exists:false requires initialization even for a reserved folder; legacy omission differs from a refused null preview. */
  target?: { directory: string; exists: boolean } | null;
}

export async function bridgeDesignListDirectories(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<DesignDirectoryListingWire> {
  return (await workspaceOp(bridge, "design.listDirectories", {
    workspaceId,
  })) as DesignDirectoryListingWire;
}

/** Whether this checkout's engine can create, rename, hide and restore Design folders. */
export function supportsDesignDirectoryChanges(bridge: RuntimeClient, workspaceId: string): boolean {
  return bridge.supportsEngineCapability?.(DESIGN_DIRECTORIES_CAPABILITY, workspaceId) === true;
}

/** Edits that still wait for their save must go first: they name frames of the folder as it is now. */
export async function bridgeDesignChangeDirectory(
  bridge: RuntimeClient,
  workspaceId: string,
  change: DesignDirectoryChange,
): Promise<DesignDirectoryChangeReply> {
  // An older folder is brought to the paged layout first, frame by frame.
  return designDirectoryChangeReplySchema.parse(await workspaceOp(bridge, "design.directory.change", { workspaceId, change }, 60_000));
}
