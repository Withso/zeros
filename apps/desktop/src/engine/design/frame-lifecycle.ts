import { DESIGN_TOOL_LIMITS } from "@zeros/design-runtime/agent-tools";
import { designCaptureFrameSource } from "@zeros/design-runtime/frame-capture";
import { DESIGN_RUNTIME_DOCUMENT_BODY_ID } from "@zeros/protocol/design-runtime";
import { escapeAttribute, escapeText } from "./source";
import { carryDesignStyles } from "@zeros/design-runtime/layer-relocation";
import { FRAME_SEED, TEXT_FRAME_SEED } from "./document-seeds";
import { readDesignStyleSourceCatalog } from "./style-sources";
import { captureDesignDependencies } from "./dependency-read-set";
import {
  designLayerCount,
  designNodeRecords,
  healDesignOids,
} from "./node-identities";
import {
  DesignRenderBudgetError,
  MAX_DESIGN_TEXT_BYTES,
  utf8Bytes,
} from "./render-budget";
import { prepareFrameRenderSource, type FrameRenderOptions } from "./render-preparation";
import { elementRecords } from "./source";
// ──────────────────────────────────────────────────────────
// Design document — authored HTML/CSS frames and canvas metadata
// ──────────────────────────────────────────────────────────
//
// A design workspace is still a Git worktree, but its authored surface is one
// deliberately small directory:
//
//   Zeros Design/*.html      one top-level file per frame
//   Zeros Design/*.css       shared authored styles
//   Zeros Design/tokens.css  typed design tokens + layout reset
//   Zeros Design/design.toml  engine-managed directory registration
//   Zeros Design/canvas.json  editable scene, frame and Foundation metadata
//   Zeros Design/rules.md     short native-authoring instructions
//
// This module is the single engine-side interpretation of that format. The
// renderer and first-party MCP server both consume these functions, so frame
// discovery, OID healing, constraints, and token parsing cannot drift.

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import {
  copiedDesignOidAttribute,
  designDuplicateReader,
  designTransferStyles,
  remapDesignStyleElements,
  createDesignWebDocumentState,
  designSlotOfNodeId,
  mutateDesignNodeAttributeSource,
  mutateDesignNodeDeleteSource,
  mutateDesignNodeDuplicateSource,
  mutateDesignNodeHtmlSource,
  mutateDesignNodeMoveSource,
  mutateDesignNodeStyles,
  validateDesignCssValue,
  rebaseDesignHtmlReferences,
} from "@zeros/design-web";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { designNodeIdSchema } from "@zeros/design-core";
import { withDesignDocumentWrite as withDocumentWrite } from "./document-write-lock";

import { designDirectoryNameFor } from "./directory-registry";
import {
  type CanvasDocument,
  type DesignFrameChange,
  type DesignFrameGeometry,
  type DesignFrameMutationInput,
  type DesignFrameRenderIdentity,
  type DesignFrameRestorePoint,
  type DesignFrameSummary,
  type DesignReadOptions,
  type FrameMeta,
} from "./document-model";
import {
  assertFrameFile,
  atomicWriteDesignSource,
  DEFAULT_FRAME_HEIGHT,
  DEFAULT_FRAME_WIDTH,
  designDirectory,
  discoverFrameFiles,
  duplicateFrameGeometry,
  nextFrameGeometry,
  normalizeGeometry,
  readBoundedDesignFrameSource,
  readCanvas,
  readCanvasContext,
  readSharedCanvasContext,
  type DesignCanvasReadContext,
  readFrameMeta,
  stripLegacyFrameMeta,
  writeCanvas,
} from "./document-storage";
import {
  assertSafeDesignWriteTarget,
  initializeDesignDocumentUnlocked,
} from "./document-transactions";
import { type DesignStorageChange } from "./metadata";
import { legacyFrameId } from "./canvas-file";
import { isDeepStrictEqual } from "node:util";
import { assertDesignFrameRestorePage, designFramePage, designPageForWrite, designPageFrameFiles } from "./pages";
import { assertDesignPageHasRoom } from "./frame-limits";
import { currentDesignWriteAuthority } from "./write-authority";
import { isDesignComponentVariantName, portableDesignName } from "@zeros/protocol/design-path";
import { DESIGN_MAX_FRAMES_PER_PAGE, designFrameCopyTitle } from "@zeros/protocol/design-pages";
import { designTitleSlug } from "./design-naming";
import {
  DESIGN_FRAMES_MOVE_LIMIT,
  type DesignComponentCopy,
  type DesignRelocation,
  type DesignMovementGuard,
} from "@zeros/protocol/design-relocation";
import { assertDesignRelocationSource, designRelocationFlowRootStyles, designRelocationRootStyles } from "./relocation-source";
import { forgetDesignComponentRender } from "./component-last-good";
import { designComponentRegistry } from "./component-registry";
import { designComponentVariantFromSource } from "./components";

export interface DesignFrameCreateInput {
  title?: string;
  pageId?: string;
  geometry?: Partial<DesignFrameGeometry>;
  seed?: {
    kind: "text";
    nodeId: string;
    text: string;
    fixedSize: boolean;
    /** The last typography the user chose, as CSS properties. */
    typography?: Readonly<Record<string, string | null>>;
  } | {
    /** Markup captured from a live page, placed inside the frame's root. */
    kind: "capture";
    html: string;
  };
}

/** Captured markup is checked like any authored fragment; past this it is
 * refused rather than cut. */
export const DESIGN_CAPTURE_HTML_MAX = 400_000;

const TEXT_SEED_TYPOGRAPHY = new Set(["font-family", "font-size", "font-weight", "font-style", "letter-spacing", "line-height"]);

/** Inline declarations for a text seed: typography only, each value a single
 * CSS value that cannot close its declaration or attribute. */
function designTextSeedTypography(typography: Readonly<Record<string, string | null>>): string {
  const entries = Object.entries(typography);
  if (entries.length > TEXT_SEED_TYPOGRAPHY.size) throw new Error("Design text typography is invalid.");
  return entries.map(([property, value]) => {
    if (!TEXT_SEED_TYPOGRAPHY.has(property) || typeof value !== "string" || !value.trim() || value.length > 256 || /[;{}<>\\]/.test(value))
      throw new Error("Design text typography is invalid.");
    validateDesignCssValue(property, value);
    return `${property}:${value.trim()};`;
  }).join("");
}

interface PendingFrameCreate {
  input: DesignFrameCreateInput;
  resolve: (created: { frame: DesignFrameSummary; restorePoint: DesignFrameRestorePoint }) => void;
  reject: (error: unknown) => void;
}

/** Creates that arrive while an earlier create waits for the document lock
 * share its turn and one canvas write: a large canvas is rewritten whole on
 * every commit. Agent calls carry their own write authority and never join. */
const frameCreateBatches = new Map<string, { requests: PendingFrameCreate[]; sealed: boolean }>();
let frameCreateBatchCount = 0;

export function designFrameCreateBatchesForTests(): number {
  return frameCreateBatchCount;
}

export async function createDesignFrame(
  workspacePath: string,
  input: DesignFrameCreateInput = {},
): Promise<DesignFrameSummary> {
  return (await createDesignFrameWithRestorePoint(workspacePath, input)).frame;
}

/** The restore point is the exact committed frame, for creation history. */
export function createDesignFrameWithRestorePoint(
  workspacePath: string,
  input: DesignFrameCreateInput = {},
): Promise<{ frame: DesignFrameSummary; restorePoint: DesignFrameRestorePoint }> {
  return new Promise((resolve, reject) => {
    const request = { input, resolve, reject };
    const key = JSON.stringify([path.resolve(workspacePath), designDirectoryNameFor(workspacePath)]);
    const shared = !currentDesignWriteAuthority();
    const open = shared ? frameCreateBatches.get(key) : undefined;
    if (open && !open.sealed) {
      open.requests.push(request);
      return;
    }
    const batch = { requests: [request], sealed: false };
    if (shared) frameCreateBatches.set(key, batch);
    withDocumentWrite(workspacePath, async () => {
      batch.sealed = true;
      if (frameCreateBatches.get(key) === batch) frameCreateBatches.delete(key);
      await createDesignFramesUnlocked(workspacePath, batch.requests);
    }).catch((error: unknown) => {
      if (frameCreateBatches.get(key) === batch) frameCreateBatches.delete(key);
      for (const pending of batch.requests) pending.reject(error);
    });
  });
}

async function createDesignFramesUnlocked(
  workspacePath: string,
  requests: readonly PendingFrameCreate[],
): Promise<void> {
  await initializeDesignDocumentUnlocked(workspacePath);
  const directory = designDirectory(workspacePath);
  const canvas = await readCanvas(workspacePath);
  const styledFrames = readDesignStyleSourceCatalog(canvas).declarations.length > 0;
  const reserved = new Set<string>();
  const sourceChanges: DesignStorageChange[] = [];
  const created: Array<{ request: PendingFrameCreate; frame: Omit<DesignFrameSummary, "modifiedAt">; restorePoint: DesignFrameRestorePoint }> = [];
  for (const request of requests) {
    try {
      const { input } = request;
      const page = designPageForWrite(canvas, input.pageId);
      assertDesignPageHasRoom(page.title, designPageFrameFiles(canvas, page).length);
      const folder = page.folder;
      const title = input.title?.trim().slice(0, 120) || "Frame";
      const base = designTitleSlug(title, { maxLength: 72, fallback: "frame" });
      const taken = (file: string) =>
        reserved.has(portableDesignName(file)) || existsSync(path.join(directory, file));
      let file = folder ? `${folder}/${base}.html` : `${base}.html`;
      for (let suffix = 2; taken(file); suffix++) {
        file = folder ? `${folder}/${base}-${suffix}.html` : `${base}-${suffix}.html`;
      }
      const oid = `f-${createHash("sha256")
        .update(`${file}:${Date.now()}:${randomUUID()}`)
        .digest("hex")
        .slice(0, 8)}`;
      const automaticGeometry = nextFrameGeometry(designPageFrameFiles(canvas, page).map(file => canvas.frames[file]!), {
        width: DEFAULT_FRAME_WIDTH,
        height: DEFAULT_FRAME_HEIGHT,
      });
      const geometry = input.geometry
        ? normalizeGeometry(input.geometry, automaticGeometry)
        : automaticGeometry;
      const textSeed = input.seed?.kind === "text" ? input.seed : undefined;
      const captureSeed = input.seed?.kind === "capture" ? input.seed : undefined;
      if (captureSeed && captureSeed.html.length > DESIGN_CAPTURE_HTML_MAX) {
        throw new Error("Captured markup is too large for one frame.");
      }
      if (textSeed && textSeed.text.length > 10_000) {
        throw new Error("Design text is too long.");
      }
      const seeded = textSeed
        ? TEXT_FRAME_SEED(
            title,
            assertDesignNodeId(textSeed.nodeId),
            textSeed.text,
            geometry.w,
            geometry.h,
            textSeed.fixedSize,
            folder ? "../tokens.css" : "./tokens.css",
            textSeed.typography ? designTextSeedTypography(textSeed.typography) : "",
          )
        : FRAME_SEED(
            title,
            oid,
            geometry.w,
            geometry.h,
            folder ? "../tokens.css" : "./tokens.css",
            // With synced app styles the frame shows the app's page background.
            styledFrames,
          );
      const source = captureSeed ? designCaptureFrameSource(seeded, `${oid}-main`, captureSeed.html, file) : seeded;
      const kind = textSeed ? "text" : "frame";
      const metadata = { id: `frame_${randomUUID().replace(/-/g, "")}`, title, kind } as const;
      reserved.add(portableDesignName(file));
      canvas.frames[file] = geometry;
      canvas.frame_info[file] = { ...metadata };
      sourceChanges.push({
        file: `${designDirectoryNameFor(workspacePath)}/${file}`,
        before: null,
        after: source,
      });
      created.push({
        request,
        frame: {
          file,
          frameId: metadata.id,
          pageId: page.id,
          title,
          kind,
          width: geometry.w,
          height: geometry.h,
          x: geometry.x,
          y: geometry.y,
          z: geometry.z,
          nodeCount: 1,
          layerCount: textSeed ? 1 : 0,
        },
        restorePoint: { file, pageId: page.id, source, geometry: { ...geometry }, metadata: { ...metadata } },
      });
    } catch (error) {
      request.reject(error);
    }
  }
  if (created.length === 0) return;
  frameCreateBatchCount++;
  try {
    await writeCanvas(workspacePath, canvas, sourceChanges);
  } catch (error) {
    for (const { request } of created) request.reject(error);
    return;
  }
  for (const { request, frame, restorePoint } of created) {
    try {
      const info = await stat(path.join(directory, frame.file));
      request.resolve({ frame: { ...frame, modifiedAt: info.mtimeMs }, restorePoint });
    } catch (error) {
      request.reject(error);
    }
  }
}



export { healDesignOids } from "./node-identities";

export async function designFrameTarget(
  workspacePath: string,
  frame: string,
  context?: DesignCanvasReadContext,
): Promise<{ file: string; target: string }> {
  const file = assertFrameFile(frame);
  if (!(await discoverFrameFiles(workspacePath, context)).includes(file)) {
    throw new Error(`Design frame not found: ${file}`);
  }
  return {
    file,
    target: path.join(designDirectory(workspacePath), file),
  };
}

async function readAndHealFrame(
  workspacePath: string,
  file: string,
  heal = true,
): Promise<{ source: string; healed: number }> {
  const target = path.join(
    designDirectory(workspacePath),
    assertFrameFile(file),
  );
  const source = await readBoundedDesignFrameSource(workspacePath, file);
  if (!heal) return { source, healed: 0 };
  const healed = healDesignOids(source);
  if (healed.changed) await atomicWriteDesignSource(target, healed.html);
  return { source: healed.html, healed: healed.fixed.length };
}

async function designFrameSummary(
  workspacePath: string,
  file: string,
  canvas: CanvasDocument,
  document: DefaultTreeAdapterTypes.Document,
  meta: FrameMeta,
  geometry: DesignFrameGeometry,
): Promise<DesignFrameSummary> {
  const info = await stat(path.join(designDirectory(workspacePath), file));
  return {
    file,
    frameId: canvas.frame_info[file]?.id ?? legacyFrameId(file),
    pageId: designFramePage(canvas, file).id,
    title: meta.title,
    kind: meta.kind,
    width: geometry.w,
    height: geometry.h,
    x: geometry.x,
    y: geometry.y,
    z: geometry.z,
    nodeCount: designNodeRecords(document).length,
    layerCount: designLayerCount(document),
    modifiedAt: info.mtimeMs,
  };
}

export async function listDesignFramesUnlocked(
  workspacePath: string,
  writeBack: boolean,
  allowMissing = false,
  context?: DesignCanvasReadContext,
): Promise<DesignFrameSummary[]> {
  if (writeBack) await initializeDesignDocumentUnlocked(workspacePath);
  const captured = context ?? (await readCanvasContext(workspacePath));
  const files = await discoverFrameFiles(workspacePath, captured);
  const canvas = captured.canvas;
  let canvasChanged = false;
  const sourceChanges: DesignStorageChange[] = [];
  const summaries: DesignFrameSummary[] = [];
  for (const file of files) {
    let source: string;
    try {
      ({ source } = await readAndHealFrame(workspacePath, file, writeBack));
    } catch (error) {
      if (!existsSync(path.join(designDirectory(workspacePath), file))) {
        if (allowMissing && !writeBack) continue;
        throw new Error(`Design frame source is missing: ${file}. Update canvas.json or restore the file.`);
      }
      if (error instanceof DesignRenderBudgetError) continue;
      throw error;
    }
    const document = parse(source, { sourceCodeLocationInfo: true });
    const meta = readFrameMeta(document, file, canvas);
    if (writeBack) {
      const after = stripLegacyFrameMeta(source, document);
      if (after !== source)
        sourceChanges.push({
          file: `${designDirectoryNameFor(workspacePath)}/${file}`,
          before: source,
          after,
        });
    }
    if (!canvas.frame_info[file]) {
      canvas.frame_info[file] = { title: meta.title, kind: meta.kind };
      canvasChanged = true;
    }
    let geometry = canvas.frames[file];
    if (!geometry) {
      geometry = nextFrameGeometry(Object.values(canvas.frames), meta);
      canvas.frames[file] = geometry;
      canvasChanged = true;
    }
    summaries.push(await designFrameSummary(workspacePath, file, canvas, document, meta, geometry));
  }
  const live = new Set(files);
  for (const file of Object.keys(canvas.frames)) {
    if (live.has(file)) continue;
    delete canvas.frames[file];
    delete canvas.frame_info[file];
    forgetDesignComponentRender(workspacePath, file);
    canvasChanged = true;
  }
  if (writeBack && (canvasChanged || sourceChanges.length))
    await writeCanvas(workspacePath, canvas, sourceChanges);
  return summaries.sort((left, right) => left.z - right.z);
}

export async function listDesignFrames(
  workspacePath: string,
  options: DesignReadOptions = {},
): Promise<DesignFrameSummary[]> {
  const writeBack = options.writeBack === true;
  return writeBack
    ? withDocumentWrite(workspacePath, () =>
        listDesignFramesUnlocked(workspacePath, true),
      )
    : listDesignFramesUnlocked(workspacePath, false);
}

/** Whether this frame is listed and its file can be read. No other frame is read. */
export async function hasDesignFrame(workspacePath: string, frame: string): Promise<boolean> {
  if (!(await discoverFrameFiles(workspacePath)).includes(frame)) return false;
  try {
    await readBoundedDesignFrameSource(workspacePath, frame);
    return true;
  } catch (error) {
    if (error instanceof DesignRenderBudgetError) return false;
    throw error;
  }
}

export async function updateDesignFrameGeometry(
  workspacePath: string,
  frame: string,
  geometry: Partial<DesignFrameGeometry>,
): Promise<DesignFrameGeometry> {
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    const { file } = await designFrameTarget(workspacePath, frame);
    const canvas = await readCanvas(workspacePath);
    const current = canvas.frames[file] ?? {
      x: 0,
      y: 0,
      w: DEFAULT_FRAME_WIDTH,
      h: DEFAULT_FRAME_HEIGHT,
      z: Object.keys(canvas.frames).length,
    };
    const next = normalizeGeometry({ ...current, ...geometry }, current);
    canvas.frames[file] = next;
    await writeCanvas(workspacePath, canvas);
    return next;
  });
}

/** Change the separate frame title and keep an existing HTML <title> in sync.
 * The source edit is a byte-range splice; unrelated formatting is retained. */
export async function renameDesignFrame(
  workspacePath: string,
  frame: string,
  nextTitle: string,
): Promise<DesignFrameSummary> {
  const file = assertFrameFile(frame);
  const title = nextTitle.trim().replace(/\s+/g, " ").slice(0, 120);
  if (!title) throw new Error("Design frame title cannot be empty.");

  const renamed = await withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    await designFrameTarget(workspacePath, file);
    const source = await readBoundedDesignFrameSource(workspacePath, file);
    const canvas = await readCanvas(workspacePath);
    const meta = readFrameMeta(
      parse(source, { sourceCodeLocationInfo: true }),
      file,
      canvas,
    );
    canvas.frame_info[file] = {
      ...canvas.frame_info[file],
      title,
      kind: meta.kind,
    };
    const updated = rewriteFrameTitleSource(source, title);
    await writeCanvas(workspacePath, canvas, [
      {
        file: `${designDirectoryNameFor(workspacePath)}/${file}`,
        before: source,
        after: updated,
      },
    ]);
    const geometry = canvas.frames[file];
    if (!geometry) return undefined;
    const document = parse(updated, { sourceCodeLocationInfo: true });
    return designFrameSummary(workspacePath, file, canvas, document, readFrameMeta(document, file, canvas), geometry);
  });

  // A frame the canvas has not placed yet takes its place after all others.
  const summary = renamed ?? (await listDesignFrames(workspacePath)).find(
    (candidate) => candidate.file === file,
  );
  if (!summary) throw new Error(`Design frame not found: ${file}`);
  return summary;
}

export function hasDesignControlCharacter(
  value: string,
  allowTextWhitespace = false,
): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 127) return true;
    if (
      code < 32 &&
      (!allowTextWhitespace || (code !== 9 && code !== 10 && code !== 13))
    ) {
      return true;
    }
  }
  return false;
}

export function assertDesignNodeId(value: string): string {
  const nodeId = value.trim();
  if (!nodeId || nodeId.length > 256 || hasDesignControlCharacter(nodeId)) {
    throw new Error("nodeId must be a stable non-empty data-oid.");
  }
  return nodeId;
}

export function rewriteFrameTitleSource(source: string, title: string): string {
  const document = parse(source, { sourceCodeLocationInfo: true });
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const { element } of elementRecords(document)) {
    if (element.tagName !== "title") continue;
    const location = element.sourceCodeLocation;
    if (location?.startTag && location.endTag)
      edits.push({
        start: location.startTag.endOffset,
        end: location.endTag.startOffset,
        text: escapeText(title),
      });
  }
  let updated = source;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    updated =
      updated.slice(0, edit.start) + edit.text + updated.slice(edit.end);
  return stripLegacyFrameMeta(
    updated,
    parse(updated, { sourceCodeLocationInfo: true }),
  );
}

function reseedFrameOids(source: string, salt: string): string {
  const document = parse(source, { sourceCodeLocationInfo: true });
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const ids = new Map<string, string>();
  let index = 0;
  for (const { element, oid } of designNodeRecords(document)) {
    const location = element.sourceCodeLocation?.attrs?.["data-oid"];
    if (!oid || !location) continue;
    const next = `o-${createHash("sha256")
      .update(`${salt}:${index++}:${oid}`)
      .digest("hex")
      .slice(0, 9)}`;
    ids.set(oid, next);
    edits.push({
      start: location.startOffset,
      end: location.endOffset,
      text: copiedDesignOidAttribute(element, oid, next),
    });
  }
  const parts: string[] = [];
  let offset = 0;
  for (const edit of edits.sort((left, right) => left.start - right.start)) {
    parts.push(source.slice(offset, edit.start), edit.text);
    offset = edit.end;
  }
  parts.push(source.slice(offset));
  return remapDesignStyleElements(parts.join(""), ids, false);
}

function designComponentHost(source: string, component: string, variant: string | null, oid: string, frameRoot = false): string {
  let selectedVariant = variant;
  if (variant !== null) {
    if (!isDesignComponentVariantName(variant))
      throw new Error("The selected component variant is invalid.");
    const declaration = designComponentVariantFromSource(source, variant);
    if (!declaration) throw new Error(`The component no longer declares the ${JSON.stringify(variant)} variant.`);
    if (declaration.state) selectedVariant = null;
  }
  const variantAttribute = selectedVariant === null ? "" : ` zd-variant="${escapeAttribute(selectedVariant)}"`;
  return `<zd-${component} data-oid="${escapeAttribute(oid)}"${frameRoot ? " data-zeros-frame-root" : ""}${variantAttribute}></zd-${component}>`;
}

export async function duplicateDesignFrame(
  workspacePath: string,
  frame: string,
  input: {
    pageId?: string; geometry?: DesignFrameGeometry; sourceVersion?: string; componentCopy?: DesignComponentCopy;
    /** The frame's source as a cut captured it; the cut may have deleted it. */
    cutSource?: string;
    cutFrameId?: string;
    cutTitle?: string;
    cutKind?: DesignFrameSummary["kind"];
  } = {},
): Promise<DesignFrameSummary> {
  const originalFile = assertFrameFile(frame);
  const cut = input.cutSource;
  if (cut !== undefined && (input.componentCopy || typeof cut !== "string" || utf8Bytes(cut) > MAX_DESIGN_TEXT_BYTES))
    throw new Error("A cut frame can only be pasted as a plain frame.");
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    if (cut === undefined) await designFrameTarget(workspacePath, originalFile);
    const canvas = await readCanvas(workspacePath);
    const page = designPageForWrite(canvas, input.pageId);
    const pageFiles = designPageFrameFiles(canvas, page);
    assertDesignPageHasRoom(page.title, pageFiles.length);
    const original = cut ?? await readBoundedDesignFrameSource(
      workspacePath,
      originalFile,
    );
    if (cut !== undefined && !input.geometry) throw new Error("A cut frame is pasted at its own geometry.");
    if (input.geometry || input.componentCopy || cut !== undefined) {
      // The cut removed the frame's canvas size, which its identity hashes;
      // hash the source at the size the cut saw.
      const sourceVersion = cut === undefined
        ? (await readDesignFrameRenderIdentityFromSource(workspacePath, originalFile, original)).sourceVersion
        : (await prepareFrameRenderSourceForFile(workspacePath, originalFile, original, { identityOnly: true },
          { ...canvas, frames: { ...canvas.frames, [originalFile]: input.geometry! } })).sourceVersion;
      if (!input.sourceVersion || sourceVersion !== input.sourceVersion)
        throw new Error("The source frame changed before the copy.");
    }
    const originalMeta = readFrameMeta(
      parse(original, { sourceCodeLocationInfo: true }),
      originalFile,
      canvas,
    );
    // A cut frame comes back as itself, not as a copy of itself.
    const title = cut === undefined
      ? designFrameCopyTitle(originalMeta.title, pageFiles.map(file => canvas.frame_info[file]?.title))
      : input.cutTitle?.trim().slice(0, 120) || originalMeta.title;
    const directory = designDirectory(workspacePath);
    const kind = (cut !== undefined ? input.cutKind : undefined) ?? originalMeta.kind;
    const extension = cut !== undefined ? path.posix.extname(originalFile) : ".html";
    const base = cut !== undefined
      ? path.posix.basename(originalFile, extension)
      : `${designTitleSlug(originalMeta.title, { maxLength: 72, fallback: "frame" })}-copy`;
    const folder = page.folder;
    const prefix = folder ? `${folder}/${base}` : base;
    let file = `${prefix}${extension}`;
    for (let suffix = 2; existsSync(path.join(directory, file)); suffix += 1) {
      file = `${prefix}-${suffix}${extension}`;
    }
    const componentName = input.componentCopy
      ? [...designComponentRegistry(canvas).files].find(([, source]) => source === originalFile)?.[0]
      : undefined;
    const existing = pageFiles.map(file => canvas.frames[file]!);
    const originalGeometry = canvas.frames[originalFile];
    const automatic = originalGeometry && pageFiles.includes(originalFile)
      ? duplicateFrameGeometry(originalGeometry, existing, originalMeta)
      : nextFrameGeometry(existing, originalMeta);
    const geometry = input.geometry ? normalizeGeometry(input.geometry, automatic) : automatic;
    const cutId = cut !== undefined ? input.cutFrameId : undefined;
    const restoreIdentity = cutId !== undefined && !Object.keys(canvas.frames).some(
      file => (canvas.frame_info[file]?.id ?? legacyFrameId(file)) === cutId,
    );
    const source = restoreIdentity
      ? rebaseDesignHtmlReferences(original, originalFile, file, { strict: true })
      : componentName
      ? FRAME_SEED(
          title,
          `f-${createHash("sha256").update(`${file}:${randomUUID()}`).digest("hex").slice(0, 8)}`,
          geometry.w,
          geometry.h,
          folder ? "../tokens.css" : "./tokens.css",
          readDesignStyleSourceCatalog(canvas).declarations.length > 0,
        ).replace(
          // The host is the frame's root, as a main's body is its component:
          // selecting the frame selects the instance, laid out by the main's page.
          /<main data-oid="[^"]*" data-zeros-frame-root style="[^"]*"><\/main>/,
          designComponentHost(original, componentName, input.componentCopy!.variant, `o-${randomUUID().replace(/-/g, "")}`, true),
        )
      : rebaseDesignHtmlReferences(reseedFrameOids(
          rewriteFrameTitleSource(original, title),
          `${file}:${randomUUID()}`,
        ), originalFile, file, { strict: true });
    canvas.frames[file] = geometry;
    canvas.frame_info[file] = { id: restoreIdentity ? cutId : `frame_${randomUUID().replace(/-/g, "")}`, title, kind };
    await writeCanvas(workspacePath, canvas, [
      {
        file: `${designDirectoryNameFor(workspacePath)}/${file}`,
        before: null,
        after: source,
      },
    ]);
    const info = await stat(path.join(directory, file));
    const duplicated = parse(source);
    return {
      file,
      frameId: canvas.frame_info[file]!.id,
      pageId: page.id,
      title,
      kind,
      width: geometry.w,
      height: geometry.h,
      x: geometry.x,
      y: geometry.y,
      z: geometry.z,
      nodeCount: designNodeRecords(duplicated).length,
      layerCount: designLayerCount(duplicated),
      modifiedAt: info.mtimeMs,
    };
  });
}

async function designFrameRestorePointUnlocked(
  workspacePath: string,
  frame: string,
  known: { context?: DesignCanvasReadContext } = {},
): Promise<{ target: string; restorePoint: DesignFrameRestorePoint }> {
  const file = assertFrameFile(frame);
  const context = known.context ?? await readCanvasContext(workspacePath);
  const { target } = await designFrameTarget(workspacePath, file, context);
  const source = await readBoundedDesignFrameSource(workspacePath, file);
  return { target, restorePoint: designFrameRestorePoint(context.canvas, file, source) };
}

/** A frame as `canvas` and its source have it. */
export function designFrameRestorePoint(canvas: CanvasDocument, file: string, source: string): DesignFrameRestorePoint {
  const meta = readFrameMeta(
    parse(source, { sourceCodeLocationInfo: true }),
    file,
    canvas,
  );
  const geometry = canvas.frames[file] ?? {
    x: 0,
    y: 0,
    w: meta.width,
    h: meta.height,
    z: Object.keys(canvas.frames).length,
  };
  return {
    file,
    pageId: designFramePage(canvas, file).id,
    source,
    geometry: { ...geometry },
    metadata: { ...canvas.frame_info[file], title: meta.title, kind: meta.kind },
  };
}

export function sameDesignFrameRestorePoint(
  left: DesignFrameRestorePoint,
  right: DesignFrameRestorePoint,
): boolean {
  return (
    left.file === right.file &&
    left.pageId === right.pageId &&
    left.source === right.source &&
    isDeepStrictEqual(
      { ...left.metadata, id: (left.metadata as FrameMeta | undefined)?.id ?? legacyFrameId(left.file) },
      { ...right.metadata, id: (right.metadata as FrameMeta | undefined)?.id ?? legacyFrameId(right.file) },
    ) &&
    left.geometry.x === right.geometry.x &&
    left.geometry.y === right.geometry.y &&
    left.geometry.w === right.geometry.w &&
    left.geometry.h === right.geometry.h &&
    left.geometry.z === right.geometry.z
  );
}

/** Capture the byte-exact source and canvas geometry needed by structural
 * history. This intentionally avoids render composition and OID healing. */
export async function captureDesignFrameRestorePoint(
  workspacePath: string,
  frame: string,
): Promise<DesignFrameRestorePoint> {
  return withDocumentWrite(
    workspacePath,
    async () =>
      (await designFrameRestorePointUnlocked(workspacePath, frame))
        .restorePoint,
  );
}

/** How often each frame places each of these components, by name and file. A
 * component's own main frame does not count. */
export async function designComponentPlacements(workspacePath: string, canvas: CanvasDocument, mains: ReadonlyMap<string, string>): Promise<Map<string, Map<string, number>>> {
  const placements = new Map([...mains.keys()].map(name => [name, new Map<string, number>()]));
  for (const file of mains.size ? Object.keys(canvas.frames) : []) {
    const source = await readBoundedDesignFrameSource(workspacePath, file).catch(() => "");
    for (const [name, main] of mains) {
      const placed = file === main ? 0 : designComponentPlacementCount(source, name);
      if (placed) placements.get(name)!.set(file, placed);
    }
  }
  return placements;
}

export function designComponentPlacementCount(source: string, component: string): number {
  const tag = `zd-${component}`;
  return source.toLowerCase().includes(`<${tag}`) ? elementRecords(parse(source)).filter(({ element }) => element.tagName === tag).length : 0;
}

/** What deleting a main component frame leaves without a definition: the
 * instances other registered frames place and how many frames place them.
 * Null for a frame that is not registered as a component. */
export async function designFrameComponentUsage(
  workspacePath: string,
  frame: string,
): Promise<{ component: string; title: string; instances: number; frames: number } | null> {
  const file = assertFrameFile(frame);
  const canvas = await readCanvas(workspacePath);
  const component = [...designComponentRegistry(canvas).files].find(([, source]) => source === file)?.[0];
  if (!component) return null;
  const placed = [...(await designComponentPlacements(workspacePath, canvas, new Map([[component, file]]))).get(component)!.values()];
  return { component, title: canvas.frame_info[file]?.title ?? component, instances: placed.reduce((sum, count) => sum + count, 0), frames: placed.length };
}

export async function deleteDesignFrame(
  workspacePath: string,
  frame: string,
  expected?: DesignFrameRestorePoint,
): Promise<DesignFrameRestorePoint> {
  const file = assertFrameFile(frame);
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    const { restorePoint } = await designFrameRestorePointUnlocked(
      workspacePath,
      file,
    );
    if (expected && !sameDesignFrameRestorePoint(restorePoint, expected)) {
      throw new Error(`Design frame changed after this history entry: ${file}`);
    }
    const canvas = await readCanvas(workspacePath);
    const order = designFrameOrder(canvas, file);
    delete canvas.frames[file];
    delete canvas.frame_info[file];
    forgetDesignComponentRender(workspacePath, file);
    await writeCanvas(workspacePath, canvas, [
      {
        file: `${designDirectoryNameFor(workspacePath)}/${file}`,
        before: restorePoint.source,
        after: null,
      },
    ]);
    return { ...restorePoint, ...order };
  });
}

/** Where a frame stands in its page's list and among all frames. One that comes
 * back needs both, or meta/canvas.json is not what it was. */
export function designFrameOrder(canvas: CanvasDocument, file: string): Pick<DesignFrameRestorePoint, "pageIndex" | "frameIndex"> {
  const id = canvas.frame_info[file]?.id;
  const pageIndex = id ? designFramePage(canvas, file).frames.indexOf(id) : -1;
  const frameIndex = Object.keys(canvas.frames).indexOf(file);
  return { ...(pageIndex >= 0 ? { pageIndex } : {}), ...(frameIndex >= 0 ? { frameIndex } : {}) };
}

/** Puts frames on the canvas as they were. From the front, so that each place
 * is right when its frame comes back. */
export function putFramesBack(canvas: CanvasDocument, points: readonly (DesignFrameRestorePoint & { metadata: NonNullable<DesignFrameRestorePoint["metadata"]> })[]): void {
  const inOrder = (key: "frameIndex" | "pageIndex") => [...points].sort((a, b) => (a[key] ?? Infinity) - (b[key] ?? Infinity) || 0);
  for (const { file, frameIndex } of points) if (frameIndex !== undefined) delete canvas.frames[file];
  for (const { file, frameIndex, geometry, metadata } of inOrder("frameIndex")) {
    if (frameIndex !== undefined) {
      const entries = Object.entries(canvas.frames);
      entries.splice(Math.min(frameIndex, entries.length), 0, [file, geometry]);
      for (const [key] of entries) delete canvas.frames[key];
      for (const [key, value] of entries) canvas.frames[key] = value;
    } else canvas.frames[file] = geometry;
    canvas.frame_info[file] = metadata;
  }
  // Only the write drops the ids of frames that are gone, and until then they take up places.
  const stay = new Set(Object.values(canvas.frame_info).map(({ id }) => id));
  for (const { pageIndex, metadata: { id } } of points) if (pageIndex !== undefined) stay.delete(id);
  for (const page of canvas.pages ?? []) page.frames = page.frames.filter(id => stay.has(id));
  for (const { file, pageIndex, metadata: { id } } of inOrder("pageIndex")) {
    const { frames } = designFramePage(canvas, file);
    if (id && pageIndex !== undefined) frames.splice(Math.min(pageIndex, frames.length), 0, id);
  }
}

/** Restore an exact frame deletion without generating new identities or
 * changing its source formatting. This is the inverse used by Command-Z. */
export async function restoreDesignFrame(
  workspacePath: string,
  restorePoint: DesignFrameRestorePoint,
): Promise<DesignFrameSummary> {
  const file = assertFrameFile(restorePoint.file);
  if (
    typeof restorePoint.source !== "string" ||
    utf8Bytes(restorePoint.source) > MAX_DESIGN_TEXT_BYTES
  ) {
    throw new Error(`Design frame restore source is invalid: ${file}`);
  }
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    const canvas = await readCanvas(workspacePath);
    const page = assertDesignFrameRestorePage(canvas, restorePoint);
    const directory = designDirectory(workspacePath);
    const target = path.join(directory, file);
    await assertSafeDesignWriteTarget(workspacePath, target);
    const document = parse(restorePoint.source, {
      sourceCodeLocationInfo: true,
    });
    const meta = { ...readFrameMeta(document, file), ...restorePoint.metadata };
    const pageFrames = designPageFrameFiles(canvas, page).length;
    if (!Object.prototype.hasOwnProperty.call(canvas.frames, file))
      assertDesignPageHasRoom(page.title, pageFrames);
    const geometry = normalizeGeometry(restorePoint.geometry, {
      x: 0,
      y: 0,
      w: meta.width,
      h: meta.height,
      z: pageFrames,
    });
    if (existsSync(target))
      throw new Error(`Design frame already exists: ${file}`);
    putFramesBack(canvas, [{ ...restorePoint, geometry, metadata: restorePoint.metadata ?? { title: meta.title, kind: meta.kind } }]);
    await writeCanvas(workspacePath, canvas, [
      {
        file: `${designDirectoryNameFor(workspacePath)}/${file}`,
        before: null,
        after: restorePoint.source,
      },
    ]);
    const info = await stat(target);
    return {
      file,
      frameId: canvas.frame_info[file]?.id,
      pageId: page.id,
      title: meta.title,
      kind: meta.kind,
      width: geometry.w,
      height: geometry.h,
      x: geometry.x,
      y: geometry.y,
      z: geometry.z,
      nodeCount: designNodeRecords(document).length,
      layerCount: designLayerCount(document),
      modifiedAt: info.mtimeMs,
    };
  });
}

/** A layer moved by hand changes two frames, an agent's change as many as it
 * may create and edit in one call. */
const MAX_FRAME_CHANGES = DESIGN_TOOL_LIMITS.creates + 2 * DESIGN_TOOL_LIMITS.edits;

async function applyDesignFrameChangesUnlocked(
  workspacePath: string,
  changes: readonly DesignFrameChange[],
  sourceVersions?: ReadonlyMap<string, string>,
): Promise<void> {
  if (changes.length < 1 || changes.length > MAX_FRAME_CHANGES)
    throw new Error("Invalid frame transfer size.");
  const context = await readCanvasContext(workspacePath);
  const canvas = await readCanvas(workspacePath);
  const sourceChanges: DesignStorageChange[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    const file = assertFrameFile(
      change.before?.file ?? change.after?.file ?? "",
    );
    if (
      seen.has(file) ||
      (change.before &&
        change.after &&
        change.before.file !== change.after.file)
    )
      throw new Error("Invalid frame transfer identity.");
    seen.add(file);
    if (change.before) assertDesignFrameRestorePage(canvas, change.before);
    if (change.after) assertDesignFrameRestorePage(canvas, change.after);
    const target = path.join(designDirectory(workspacePath), file);
    await assertSafeDesignWriteTarget(workspacePath, target);
    if (change.before) {
      const { restorePoint } = await designFrameRestorePointUnlocked(
        workspacePath,
        file,
        { context },
      );
      if (!sameDesignFrameRestorePoint(restorePoint, change.before))
        throw new Error("The frame changed before the layer move.");
    } else if (existsSync(target))
      throw new Error("The destination frame already exists.");
    if (change.after) {
      if (utf8Bytes(change.after.source) > MAX_DESIGN_TEXT_BYTES)
        throw new Error("The destination frame is too large.");
    } else {
      delete canvas.frames[file];
      delete canvas.frame_info[file];
      forgetDesignComponentRender(workspacePath, file);
    }
    sourceChanges.push({
      file: `${designDirectoryNameFor(workspacePath)}/${file}`,
      before: change.before?.source ?? null,
      after: change.after?.source ?? null,
    });
  }
  putFramesBack(canvas, changes.flatMap(({ after }) => (after ? [{ ...after,
    geometry: normalizeGeometry(after.geometry, after.geometry), metadata: after.metadata ?? { title: "Frame", kind: "frame" } }] : [])));
  // Count after applying every change: a frame leaving a full page may be listed after the one arriving.
  for (const change of changes) {
    if (!change.after || change.before) continue;
    const page = designFramePage(canvas, change.after.file);
    if (designPageFrameFiles(canvas, page).length > DESIGN_MAX_FRAMES_PER_PAGE)
      assertDesignPageHasRoom(page.title, DESIGN_MAX_FRAMES_PER_PAGE);
  }
  const dependencies = await captureDesignDependencies(async () => {
    for (const change of changes) {
      const before = change.before;
      const expected = before && sourceVersions?.get(before.file);
      if (!before || !expected) continue;
      const identity = await readDesignFrameRenderIdentityFromSource(workspacePath, before.file, before.source);
      if (identity.sourceVersion !== expected)
        throw new Error("The frame or its stylesheet dependencies changed before the layer move.");
    }
  });
  // The metadata journal publishes both source files and geometry as one
  // recoverable Design storage transaction.
  await writeCanvas(workspacePath, canvas, sourceChanges, { rollbackOnFailure: true, assertInputs: dependencies.assertCurrent });
}

export async function restoreDesignFrameChanges(
  workspacePath: string,
  changes: readonly DesignFrameChange[],
  direction: "undo" | "redo",
): Promise<void> {
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    return applyDesignFrameChangesUnlocked(
      workspacePath,
      direction === "undo"
        ? changes.map(({ before, after }) => ({ before: after, after: before }))
        : changes,
    );
  });
}

/** Move several canvas frames in one recoverable canvas write. Every frame's
 * geometry must still equal the `from` it was measured at, so a stale gesture
 * or undo moves none of them. Frame sources are untouched. */
export async function moveDesignFrameGeometries(
  workspacePath: string,
  moves: readonly { file: string; from: DesignFrameGeometry; to: DesignFrameGeometry }[],
): Promise<void> {
  if (moves.length < 1 || moves.length > DESIGN_FRAMES_MOVE_LIMIT)
    throw new Error(`Move between 1 and ${DESIGN_FRAMES_MOVE_LIMIT} frames at a time.`);
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    const canvas = await readCanvas(workspacePath);
    const seen = new Set<string>();
    for (const move of moves) {
      const file = assertFrameFile(move.file);
      if (seen.has(file)) throw new Error("Each frame moves once.");
      seen.add(file);
      const current = canvas.frames[file];
      if (
        !current ||
        current.x !== move.from.x ||
        current.y !== move.from.y ||
        current.w !== move.from.w ||
        current.h !== move.from.h ||
        current.z !== move.from.z
      )
        throw new Error("A frame moved or changed before this move. Refresh and try again.");
      canvas.frames[file] = normalizeGeometry({ ...current, ...move.to }, current);
    }
    await writeCanvas(workspacePath, canvas, [], { rollbackOnFailure: true });
  });
}

/** The Design surface owns cross-document moves. Source is extracted inside
 * the engine; the renderer supplies only identities, geometry and CSS values. */
export async function transferDesignNode(
  workspacePath: string,
  input: DesignFrameMutationInput & {
    /** Copy into the destination; preserve the exact original source bytes. */
    duplicateNodeId?: string;
    /** The source frame as a cut captured it, before the cut removed the
     * layer; it must still be the version named by `sourceVersion`. */
    cutSource?: string;
    pageId?: string;
    componentCopy?: DesignComponentCopy;
    destinationFrame?: string;
    destinationSourceVersion?: string;
    parentId?: string;
    beforeId?: string | null;
    styles?: Record<string, string | null>;
    relocation?: DesignRelocation;
    movementGuard?: DesignMovementGuard;
    destinationMovementGuard?: DesignMovementGuard;
    /** A static destination parent becomes the positioned container of an
     * absolutely placed layer in the same move. */
    parentStyles?: { position: "relative" };
    /** A whole body-rooted frame keeps its body's background on the layer
     * that now holds its content. */
    frameBackground?: string;
    geometry: DesignFrameGeometry;
  },
): Promise<{ frame: string; nodeId: string; changes: DesignFrameChange[] }> {
  if (input.duplicateNodeId !== undefined) {
    input = { ...input, duplicateNodeId: designNodeIdSchema.parse(input.duplicateNodeId) };
    if (input.duplicateNodeId === input.nodeId) throw new Error("A copy needs a fresh identity.");
  }
  if (input.cutSource !== undefined && (input.duplicateNodeId === undefined || input.componentCopy ||
    typeof input.cutSource !== "string" || utf8Bytes(input.cutSource) > MAX_DESIGN_TEXT_BYTES))
    throw new Error("A cut layer can only be pasted as a plain copy.");
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    const sourceFile = assertFrameFile(input.frame);
    const from = input.cutSource === undefined
      ? (await designFrameRestorePointUnlocked(workspacePath, sourceFile)).restorePoint
      : null;
    const original = input.cutSource ?? from!.source;
    if (
      input.movementGuard &&
      (input.movementGuard.sourceVersion !== input.sourceVersion ||
        (input.movementGuard.geometry && from &&
          !isDeepStrictEqual(input.movementGuard.geometry, from.geometry)))
    )
      throw new Error(
        "The source frame geometry changed before the layer move.",
      );
    const relocationStyles = input.relocation
      ? designRelocationRootStyles(input.relocation, input.styles)
      : null;
    if (
      input.parentStyles !== undefined &&
      !isDeepStrictEqual(input.parentStyles, { position: "relative" })
    )
      throw new Error("A layer move can only make its new parent positioned.");
    if (input.frameBackground !== undefined)
      validateDesignCssValue("background-color", input.frameBackground);
    // A cut has already removed the layer: its copy comes from the source
    // the cut captured, which must still be the version the paste names.
    const cutGeometry = input.cutSource !== undefined ? input.movementGuard?.geometry : undefined;
    const canvasAtCut = cutGeometry ? await readCanvas(workspacePath) : undefined;
    const identity = await prepareFrameRenderSourceForFile(workspacePath, sourceFile, original, { identityOnly: true },
      canvasAtCut && cutGeometry ? { ...canvasAtCut, frames: { ...canvasAtCut.frames, [sourceFile]: cutGeometry } } : undefined);
    if (identity.sourceVersion !== input.sourceVersion)
      throw new Error("The source frame changed before the layer move.");
    if (input.destinationFrame === sourceFile && !relocationStyles)
      throw new Error("Use a node move for layers in the same frame.");
    const fromSource = healDesignOids(original).html;
    const sourceDocument = parse(fromSource, { sourceCodeLocationInfo: true });
    const bodyElement = elementRecords(sourceDocument).find(
      ({ element }) => element.tagName === "body",
    )?.element;
    const bodyRoots = (bodyElement?.childNodes ?? []).filter(
      (node): node is DefaultTreeAdapterTypes.Element =>
        "tagName" in node && node.attrs.some((attribute) => attribute.name === "data-oid"),
    );
    const headElement = elementRecords(sourceDocument).find(
      ({ element }) => element.tagName === "head",
    )?.element;
    const declaresComponentOptions = (headElement?.childNodes ?? []).some(
      (child) => "tagName" in child && child.tagName === "template" &&
        child.attrs.some((attribute) => attribute.name === "data-zd-options"),
    );
    const runtimeRootElement = bodyRoots.length === 1 &&
      (bodyRoots[0]!.attrs.some((attribute) => attribute.name === "data-zeros-frame-root") || declaresComponentOptions)
      ? bodyRoots[0]
      : undefined;
    const runtimeRoot = runtimeRootElement && designNodeRecords(sourceDocument).find(
      (candidate) => candidate.element === runtimeRootElement,
    );
    const canvas = input.componentCopy ? await readCanvas(workspacePath) : undefined;
    const componentName = canvas
      ? [...designComponentRegistry(canvas).files].find(([, source]) => source === sourceFile)?.[0]
      : undefined;
    const linkedMainCopy = input.componentCopy !== undefined && componentName !== undefined;
    const semanticRootCopy = input.duplicateNodeId !== undefined &&
      !linkedMainCopy &&
      runtimeRoot?.oid === input.nodeId;
    const wholeFrame = input.nodeId === DESIGN_RUNTIME_DOCUMENT_BODY_ID || linkedMainCopy;
    if (
      input.componentCopy &&
      (!input.duplicateNodeId ||
        (!linkedMainCopy && input.nodeId !== DESIGN_RUNTIME_DOCUMENT_BODY_ID && runtimeRoot?.oid !== input.nodeId))
    )
      throw new Error("A linked component copy must duplicate a whole frame.");
    if (wholeFrame && input.cutSource !== undefined)
      throw new Error("A cut frame is pasted as a frame.");
    if (
      wholeFrame &&
      (!input.destinationFrame ||
        input.destinationFrame === sourceFile ||
        !relocationStyles)
    )
      throw new Error("A whole frame can only be nested into another frame.");
    // Within its own frame an instance keeps the definition it expands from.
    if (relocationStyles && !wholeFrame && !semanticRootCopy && input.destinationFrame !== sourceFile)
      assertDesignRelocationSource(fromSource, input.nodeId);
    const record = wholeFrame
      ? undefined
      : designNodeRecords(sourceDocument).find(
          (record) => record.oid === input.nodeId,
        );
    const bodyLocation = bodyElement?.sourceCodeLocation;
    const span = wholeFrame
      ? bodyLocation?.startTag && bodyLocation.endTag
        ? {
            startOffset: bodyLocation.startTag.endOffset,
            endOffset: bodyLocation.endTag.startOffset,
          }
        : undefined
      : record?.element.sourceCodeLocation;
    if ((!wholeFrame && !record) || !span)
      throw new Error("The layer has no movable source span.");
    if (input.destinationFrame === sourceFile && relocationStyles && from) {
      if (input.destinationSourceVersion !== input.sourceVersion)
        throw new Error("The destination frame changed before the layer move.");
      const nodeId = input.duplicateNodeId ?? input.nodeId;
      const moved = mutateDesignNodeMoveSource(
        input.duplicateNodeId ? mutateDesignNodeDuplicateSource(fromSource, input.nodeId, input.duplicateNodeId) : fromSource,
        nodeId,
        input.parentId ?? "::zeros-document-body",
        input.beforeId ?? null,
      );
      const state = createDesignWebDocumentState({
        documentId: "transfer",
        entryFile: sourceFile,
        files: { [sourceFile]: moved },
      });
      // A flex or grid drop slot places the layer in that flow, as across frames.
      const sameFrameFlowSlot = input.styles?.position === "relative" || input.styles?.position === "static";
      let source = mutateDesignNodeStyles(state, {
        nodeId,
        styles: sameFrameFlowSlot ? designRelocationFlowRootStyles(input.relocation, input.styles!) : relocationStyles,
        scope: "inline",
        appendInlineOverrides: true,
      }).files[sourceFile]!;
      source = withPositionedParent(source, sourceFile, input.parentId, input.parentStyles);
      const changes = [{ before: from, after: { ...from, source } }];
      await applyDesignFrameChangesUnlocked(
        workspacePath,
        changes,
        new Map([[sourceFile, input.sourceVersion]]),
      );
      return { frame: sourceFile, nodeId, changes };
    }
    const body = bodyElement;
    const bodySpan = bodyLocation;
    if (!body || !bodySpan?.startTag || !bodySpan.endTag)
      throw new Error("The source frame needs an explicit body.");
    let nodeId = input.nodeId;
    let fragment = fromSource.slice(span.startOffset, span.endOffset);
    let linkedComponentCopy = false;
    if (wholeFrame) {
      const taken = new Set([
        ...designNodeRecords(sourceDocument).map((candidate) => candidate.oid),
      ]);
      do nodeId = `frame-${randomUUID().slice(0, 8)}`;
      while (taken.has(nodeId));
      if (input.componentCopy && componentName) {
        fragment = designComponentHost(original, componentName, input.componentCopy.variant, `o-${randomUUID().replace(/-/g, "")}`);
        linkedComponentCopy = true;
      }
      // The body's own class and inline style carry to the new layer unless
      // the registered main has been replaced by a linked host.
      const carried = linkedComponentCopy ? "" : ["class", "style"]
        .map((name) => [name, body.attrs.find((attribute) => attribute.name === name)?.value] as const)
        .filter(([, value]) => value)
        .map(([name, value]) => ` ${name}="${escapeAttribute(value!)}"`)
        .join("");
      fragment = `<div data-oid="${nodeId}"${carried}>${fragment}</div>`;
    }
    let copies;
    if (input.duplicateNodeId) {
      const duplicate = designDuplicateReader(fragment, linkedComponentCopy ? undefined :
        (_, ids) => designTransferStyles(record?.element ?? body, ids));
      const copy = duplicate(nodeId, input.duplicateNodeId);
      fragment = copy.fragment;
      if (copy.transfer) copies = [copy.transfer];
      nodeId = input.duplicateNodeId;
    }
    const root =
      wholeFrame ||
      record!.element.attrs.some(
        (attribute) => attribute.name === "data-zeros-frame-root",
      );
    const removeFrame =
      wholeFrame ||
      (root &&
        body.childNodes.filter(
          (child) =>
            "tagName" in child &&
            child.attrs.some((attribute) => attribute.name === "data-oid"),
        ).length === 1);
    const remaining = removeFrame || input.duplicateNodeId || !from
      ? null
      : {
          ...from,
          source: mutateDesignNodeDeleteSource(fromSource, input.nodeId),
        };
    let destination: DesignFrameRestorePoint | null = null;
    let after: DesignFrameRestorePoint;
    if (input.destinationFrame) {
      destination = (
        await designFrameRestorePointUnlocked(
          workspacePath,
          input.destinationFrame,
        )
      ).restorePoint;
      if (
        input.destinationMovementGuard &&
        (input.destinationMovementGuard.sourceVersion !==
          input.destinationSourceVersion ||
          (input.destinationMovementGuard.geometry &&
            !isDeepStrictEqual(
              input.destinationMovementGuard.geometry,
              destination.geometry,
            )))
      )
        throw new Error(
          "The destination frame geometry changed before the layer move.",
        );
      if (
        input.pageId !== undefined &&
        destination.pageId !==
          designPageForWrite(await readCanvas(workspacePath), input.pageId).id
      )
        throw new Error(
          "The destination frame does not belong to the requested Design page.",
        );
      const destinationIdentity = await readDesignFrameRenderIdentityFromSource(
        workspacePath,
        destination.file,
        destination.source,
      );
      if (destinationIdentity.sourceVersion !== input.destinationSourceVersion)
        throw new Error("The destination frame changed before the layer move.");
      // Imported directory styles reach every frame; the source's own
      // stylesheets travel below as dependencies of the moved layer.
      const destinationSource = healDesignOids(destination.source).html;
      const destinationIds = new Set(
        designNodeRecords(parse(destinationSource)).map((record) => record.oid),
      );
      if (
        designNodeRecords(parse(fragment)).some(
          (record) => record.oid && destinationIds.has(record.oid),
        )
      )
        throw new Error(
          "The destination already contains one of these layer identities.",
        );
      fragment = mutateDesignNodeAttributeSource(
        fragment,
        nodeId,
        "data-zeros-frame-root",
        null,
        sourceFile,
      );
      // HTML insertion takes Design-root-relative fragments. Retain the
      // original source origin before adapting to that existing contract.
      fragment = rebaseDesignHtmlReferences(fragment, sourceFile, "", {
        strict: true,
      });
      let source = mutateDesignNodeHtmlSource(
        destinationSource,
        input.parentId ?? "::zeros-document-body",
        fragment,
        "append",
        destination.file,
      );
      if (input.beforeId)
        source = mutateDesignNodeMoveSource(
          source,
          nodeId,
          input.parentId ?? "::zeros-document-body",
          input.beforeId,
        );
      source = withPositionedParent(source, destination.file, input.parentId, input.parentStyles);
      if (!linkedComponentCopy)
        source = carryDesignStyles(sourceDocument, fromSource, sourceFile, [span], source, destination.file, undefined, copies);
      after = { ...destination, source };
    } else {
      const base = "frame";
      const page = designPageForWrite(
        await readCanvas(workspacePath),
        input.pageId,
      );
      const prefix = page.folder ? page.folder + "/" : "";
      let file = `${prefix}${base}.html`;
      for (
        let suffix = 2;
        existsSync(path.join(designDirectory(workspacePath), file));
        suffix++
      )
        file = `${prefix}${base}-${suffix}.html`;
      fragment = mutateDesignNodeAttributeSource(
        fragment,
        nodeId,
        "data-zeros-frame-root",
        "",
        sourceFile,
      );
      let head = fromSource.slice(0, bodySpan.startTag.endOffset);
      if (copies) {
        for (const { element } of elementRecords(sourceDocument).reverse()) {
          const location = element.sourceCodeLocation;
          if (element.tagName === "style" && location && location.endOffset <= bodySpan.startTag.endOffset)
            head = head.slice(0, location.startOffset) + head.slice(location.endOffset);
        }
      }
      const document = head + fragment + fromSource.slice(bodySpan.endTag.startOffset);
      after = {
        file,
        pageId: page.id,
        source: rebaseDesignHtmlReferences(
          copies ? carryDesignStyles(sourceDocument, fromSource, sourceFile, [span], document, sourceFile, undefined, copies) : document,
          sourceFile,
          file,
          { strict: true },
        ),
        geometry: normalizeGeometry(input.geometry, input.geometry),
        metadata: {
          id: `frame_${randomUUID().replace(/-/g, "")}`,
          title: "Frame",
          kind: "frame",
        },
      };
    }
    // A drop slot in an auto layout (flex or grid) places the layer itself;
    // it joins that flow with its appearance and pose, not its free offset.
    const flowSlot =
      relocationStyles !== null &&
      input.destinationFrame !== undefined &&
      (input.styles?.position === "relative" || input.styles?.position === "static");
    // The frame is the layer's size rounded up to whole pixels.
    const fitsFrame = (size: string, frame: number) => {
      const gap = frame - Number.parseFloat(size);
      return gap > -0.5 && gap < 1;
    };
    // A layer that becomes a frame is that frame. Unturned at its corner and
    // at its size, its root follows the frame like a new frame's root: a
    // pixel size would leave its fill and children behind on the next resize.
    const becomesFrame = !flowSlot && !input.destinationFrame && relocationStyles !== null &&
      relocationStyles.transform === "none" && relocationStyles.left === "0px" && relocationStyles.top === "0px" &&
      fitsFrame(relocationStyles.width!, after.geometry.w) && fitsFrame(relocationStyles.height!, after.geometry.h);
    const placedStyles = flowSlot
      ? designRelocationFlowRootStyles(input.relocation, input.styles!)
      : becomesFrame ? { ...relocationStyles, width: "100%", height: "100vh" } : relocationStyles;
    const styles = placedStyles
      ? {
          ...(input.frameBackground && wholeFrame
            ? { "background-color": input.frameBackground }
            : {}),
          ...placedStyles,
        }
      : (input.destinationFrame
        ? (input.styles ?? {})
        : {
            ...input.styles,
            position: "relative",
            left: "auto",
            top: "auto",
            right: "auto",
            bottom: "auto",
            width: "100%",
            height: "100vh",
            "flex-grow": "0",
            "flex-shrink": "0",
            "flex-basis": "auto",
          });
    if (Object.keys(styles).length) {
      const state = createDesignWebDocumentState({
        documentId: "transfer",
        entryFile: after.file,
        files: { [after.file]: after.source },
      });
      after.source = mutateDesignNodeStyles(state, {
        nodeId,
        styles,
        scope: "inline",
        appendInlineOverrides: relocationStyles !== null,
      }).files[after.file]!;
    }
    const changes = [
      ...(from && !input.duplicateNodeId ? [{ before: from, after: remaining }] : []),
      { before: destination, after },
    ];
    await applyDesignFrameChangesUnlocked(
      workspacePath,
      changes,
      new Map([
        ...(input.cutSource === undefined ? [[sourceFile, input.sourceVersion] as const] : []),
        ...(destination
          ? [[destination.file, input.destinationSourceVersion!] as const]
          : []),
      ]),
    );
    return { frame: after.file, nodeId, changes };
  });
}

/** Make a static destination parent the containing block of a layer placed
 * absolutely inside it. The body already is one. */
function withPositionedParent(
  source: string,
  file: string,
  parentId: string | undefined,
  parentStyles: { position: "relative" } | undefined,
): string {
  // A slot's frame is the main component's to position.
  if (!parentStyles || !parentId || parentId === DESIGN_RUNTIME_DOCUMENT_BODY_ID || designSlotOfNodeId(parentId)) return source;
  const state = createDesignWebDocumentState({
    documentId: "transfer",
    entryFile: file,
    files: { [file]: source },
  });
  return mutateDesignNodeStyles(state, {
    nodeId: parentId,
    styles: parentStyles,
    scope: "inline",
    appendInlineOverrides: true,
  }).files[file]!;
}

/** Replace one present frame with an exact prior/later history state. The
 * expected state makes stale undo/redo fail closed instead of overwriting an
 * out-of-band source change. */
export async function replaceDesignFrameFromHistory(
  workspacePath: string,
  expected: DesignFrameRestorePoint,
  replacement: DesignFrameRestorePoint,
): Promise<DesignFrameSummary> {
  const file = assertFrameFile(expected.file);
  if (assertFrameFile(replacement.file) !== file) {
    throw new Error("Design frame history cannot change file identity.");
  }
  if (
    typeof replacement.source !== "string" ||
    utf8Bytes(replacement.source) > MAX_DESIGN_TEXT_BYTES
  ) {
    throw new Error(`Design frame restore source is invalid: ${file}`);
  }
  return withDocumentWrite(workspacePath, async () => {
    await initializeDesignDocumentUnlocked(workspacePath);
    const { target, restorePoint: current } =
      await designFrameRestorePointUnlocked(workspacePath, file);
    if (!sameDesignFrameRestorePoint(current, expected)) {
      throw new Error(`Design frame changed after this history entry: ${file}`);
    }
    const document = parse(replacement.source, {
      sourceCodeLocationInfo: true,
    });
    const meta = { ...readFrameMeta(document, file), ...replacement.metadata };
    const geometry = normalizeGeometry(replacement.geometry, current.geometry);
    const canvas = await readCanvas(workspacePath);
    assertDesignFrameRestorePage(canvas, replacement);
    canvas.frames[file] = geometry;
    canvas.frame_info[file] = replacement.metadata ?? {
      title: meta.title,
      kind: meta.kind,
    };
    await writeCanvas(workspacePath, canvas, [
      {
        file: `${designDirectoryNameFor(workspacePath)}/${file}`,
        before: current.source,
        after: replacement.source,
      },
    ]);
    const info = await stat(target);
    return {
      file,
      title: meta.title,
      kind: meta.kind,
      width: geometry.w,
      height: geometry.h,
      x: geometry.x,
      y: geometry.y,
      z: geometry.z,
      nodeCount: designNodeRecords(document).length,
      layerCount: designLayerCount(document),
      modifiedAt: info.mtimeMs,
    };
  });
}

export async function prepareFrameRenderSourceForFile(
  workspacePath: string,
  file: string,
  source: string,
  options: FrameRenderOptions = {},
  /** A canvas the caller already read for this request. */
  readCanvasDocument?: CanvasDocument,
): Promise<{
  document: DefaultTreeAdapterTypes.Document;
  meta: FrameMeta;
  width: number;
  height: number;
  x: number;
  y: number;
  sanitized: string;
  sourceVersion: string;
}> {
  const healed = healDesignOids(source);
  const document = healed.document ?? parse(healed.html, { sourceCodeLocationInfo: true });
  const canvas = readCanvasDocument ?? (await readSharedCanvasContext(workspacePath)).canvas;
  const meta = readFrameMeta(document, file, canvas);
  const geometry = canvas.frames[file];
  const width = geometry?.w ?? meta.width;
  const height = geometry?.h ?? meta.height;
  const render = await prepareFrameRenderSource(workspacePath, source, {
    width,
    height,
  }, undefined, undefined, file, canvas, options);
  return {
    document,
    meta,
    width,
    height,
    x: geometry?.x ?? 0,
    y: geometry?.y ?? 0,
    ...render,
  };
}

/** Hash the exact frame bytes already obtained from a verified descriptor. */
export async function readDesignFrameRenderIdentityFromSource(
  workspacePath: string,
  frame: string,
  source: string,
): Promise<DesignFrameRenderIdentity> {
  const file = assertFrameFile(frame);
  const render = await prepareFrameRenderSourceForFile(
    workspacePath,
    file,
    source,
    { identityOnly: true },
  );
  return { file, sourceVersion: render.sourceVersion };
}
