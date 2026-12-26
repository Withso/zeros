import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { parse } from "parse5";
import {
  DESIGN_BATCH_CAPTURE_HTML_BYTES,
  DESIGN_BATCH_CAPTURE_MAX_ITEMS,
  DESIGN_BATCH_CAPTURE_PIXELS,
  DESIGN_BATCH_CAPTURE_STYLESHEET_BYTES,
  DESIGN_BATCH_CAPTURE_TIMEOUT_MS,
  DESIGN_CAPTURE_HTML_BYTES,
  DESIGN_CAPTURE_PNG_BYTES,
  DESIGN_THUMBNAILS_REPLY_DATA_BYTES,
  designBatchCaptureReplySchema,
  designCaptureSheetUrl,
  designThumbnailsReadReplySchema,
  designThumbnailsReadSchema,
  designThumbnailsRenderSchema,
  designThumbnailsReplySchema,
  type DesignBatchCaptureReply,
  type DesignBatchCaptureRequest,
  type DesignThumbnailsReadReply,
  type DesignThumbnailsRender,
  type DesignThumbnailsReply,
} from "@zeros/protocol/design-capture";
import { designHostSignal, resolveDesignCaptureConfig, type DesignCaptureConfig } from "./capture-client";
import { adoptDesignComponentRenderFromWorker, DESIGN_LAST_GOOD_ON_ENGINE, designComponentRenderMark, takeDesignComponentRenderForEngine } from "./component-last-good";
import { designDirectoryNameFor } from "./directory-registry";
import { designCatalogRevision, inspectDesignCatalog } from "./catalog-storage";
import { durableDesignDependenciesCurrent, isDesignDependencyCaptureActive } from "./dependency-read-set";
import { assertDesignThemeName, designFrameIdentityContextOf, prepareRegisteredDesignFrameParts } from "./document";
import { assertFrameFile, designDirectory, readSharedCanvasContext } from "./document-storage";
import { designDirectoryEntry } from "./metadata";
import { MAX_DESIGN_TEXT_BYTES } from "./render-budget";
import { composeFrameSourcesInWorkers, designPreparationWorkerCount } from "./preparation-pool";
import { composeRetainedFrameRender, prepareFrameRenderSource } from "./render-preparation";
import { noteDesignFrameReused, takeDesignFrame } from "./retained-frames";
import { designReadScopeValue, readSafeRegularFile, withDesignReadScope } from "./safe-files";
import { parseDesignSource } from "./shared-parse";
import { elementRecords } from "./source";
import { designStyleSourcesUseFonts, designTailwindBatchCss, frameStyleSourceIds, frameStyleSources, readDesignStyleSourceCatalog } from "./style-sources";
import { applyDesignSurfaceTheme } from "./surface-document";
import {
  DESIGN_THUMBNAIL_COMPOSER,
  currentDesignThumbnailPipeline,
  designThumbnailPipeline,
  designThumbnailSiblings,
  noteDesignThumbnailPipeline,
  readDesignThumbnailVersion,
  readStoredDesignThumbnail,
  storeDesignThumbnail,
  type DesignThumbnailVariant,
} from "./thumbnail-store";

const MAX_LAYOUT_SIDE = 16_384;
// Experimental: ZEROS_DESIGN_THUMBNAIL_BATCH_TAILWIND=1 turns it on for a
// pixel comparison against per-frame builds.
const testing = { batchTailwind: process.env.ZEROS_DESIGN_THUMBNAIL_BATCH_TAILWIND === "1" };
/** One Tailwind sheet per batch, compiled for every frame's candidates,
 * instead of one compile per frame. Off until the capture host shows it
 * draws the same pixels as per-frame builds. */
const batchTailwind = () => testing.batchTailwind;

export function configureDesignThumbnailBatchTailwindForTests(enabled: boolean): void {
  testing.batchTailwind = enabled;
}
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const MAX_REPLY_BYTES = DESIGN_BATCH_CAPTURE_MAX_ITEMS * Math.ceil((DESIGN_CAPTURE_PNG_BYTES * 4) / 3) + 1024 * 1024;

type Frame = { file: string; sourceVersion: string };
/** A frame sent without a version is pictured, and prepared, as it is now. */
type Requested = { file: string; sourceVersion?: string };
type PreparedFrame = NonNullable<DesignThumbnailsReply["prepared"]>[number];
type Item = DesignBatchCaptureRequest["items"][number];
export interface DesignThumbnailBatch {
  request: DesignBatchCaptureRequest;
  /** Batch item id -> the frame it pictures. */
  frames: ReadonlyMap<string, Frame>;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const distinctBytes = (parts: ReadonlyArray<{ css: string }>) =>
  [...new Set(parts.map((part) => part.css))].reduce((total, css) => total + css.length, 0);
const UNPICTURED = "This frame could not be pictured.";
/** Per-frame errors reach the renderer path-free: system errors and messages
 * naming the checkout or home directory become a generic one. */
const failure = (error: unknown, root: string) => {
  const message = error instanceof Error && !("syscall" in error) ? error.message.slice(0, 500) : "";
  return !message || message.includes(path.resolve(root)) || message.includes(homedir()) ? UNPICTURED : message;
};

// Placeholders are the engine's own empty <style> elements, inserted as text,
// so a string search finds the ones the canvas splices into.
const PLACEHOLDER = /<style((?: [^\s"'>/=]+="[^"<>]*")*)><\/style>/g;
const BEFORE_HEAD = /<(?:head|body)[\s/>]/i;

type Part = { token: string; css: string; foreign?: true };

/** Each placeholder of the frame's skeleton becomes a link to its sheet, in
 * place. A placeholder inside SVG keeps its CSS inline: a <link> there is
 * not a stylesheet. */
function linkSheets(skeleton: string, sheets: readonly Part[], link: (css: string) => string): string {
  if (sheets.length === 0) return skeleton;
  const parts = new Map(sheets.map((sheet) => [sheet.token, sheet]));
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const match of skeleton.matchAll(PLACEHOLDER)) {
    const token = /(?:^| )data-zeros-sheet="([^"]*)"/.exec(match[1]!)?.[1];
    const part = token === undefined ? undefined : parts.get(token);
    if (!part) continue;
    edits.push({ start: match.index, end: match.index + match[0].length, text: part.foreign
      ? `<style${match[1]}>${part.css}</style>`
      : `<link rel="stylesheet" href="${link(part.css)}"${match[1]}>` });
  }
  if (edits.length !== parts.size) return linkParsedSheets(skeleton, parts, link);
  let html = "", at = 0;
  for (const edit of edits) {
    html += skeleton.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return html + skeleton.slice(at);
}

/** The canvas's theme on the root element, as applyDesignSurfaceTheme sets
 * it, parsing only the text before <head> or <body> that holds the root tag. */
function themeRoot(html: string, theme: string | null): string {
  const end = html.search(BEFORE_HEAD);
  const prefix = end > 0 ? parse(html.slice(0, end), { sourceCodeLocationInfo: true }) : null;
  const location = prefix && elementRecords(prefix).find(({ element }) => element.tagName === "html")?.element.sourceCodeLocation;
  if (!location?.startTag) return applyDesignSurfaceTheme(html, theme);
  const authored = location.attrs?.["data-zd-theme"];
  const attribute = theme === null ? "" : `data-zd-theme="${theme}"`;
  if (authored) return `${html.slice(0, authored.startOffset)}${attribute}${html.slice(authored.endOffset)}`;
  if (theme === null) return html;
  const at = location.startTag.startOffset + "<html".length;
  return `${html.slice(0, at)} ${attribute}${html.slice(at)}`;
}

/** The same edits, found by a parse when the text search does not account for every sheet. */
function linkParsedSheets(skeleton: string, parts: ReadonlyMap<string, Part>, link: (css: string) => string): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const { element } of elementRecords(parseDesignSource(skeleton))) {
    const token = element.tagName === "style" ? element.attrs.find((attribute) => attribute.name === "data-zeros-sheet")?.value : undefined;
    const sheet = token === undefined ? undefined : parts.get(token)?.css;
    const location = element.sourceCodeLocation;
    if (sheet === undefined || !location?.startTag || !location.endTag) continue;
    const attributes = skeleton.slice(location.startTag.startOffset + "<style".length, location.startTag.endOffset - 1);
    edits.push({ start: location.startOffset, end: location.endOffset, text: element.namespaceURI === HTML_NAMESPACE
      ? `<link rel="stylesheet" href="${link(sheet)}"${attributes}>`
      : `<style${attributes}>${sheet}</style>` });
  }
  let html = skeleton;
  for (const edit of edits.sort((left, right) => right.start - left.start))
    html = `${html.slice(0, edit.start)}${edit.text}${html.slice(edit.end)}`;
  return html;
}

async function assertThumbnailTarget(root: string, input: { directoryId: string; theme: string | null }): Promise<void> {
  if (designDirectoryEntry(root, designDirectoryNameFor(root))?.id !== input.directoryId)
    throw new Error("The active Design directory changed. Refresh before rendering thumbnails.");
  if (input.theme !== null) await assertDesignThemeName(root, input.theme);
}

function frameId(canvas: { frame_info: Record<string, unknown> }, file: string): string | null {
  const id = (canvas.frame_info[file] as { id?: unknown } | undefined)?.id;
  return typeof id === "string" ? id : null;
}


type ComposedRender = Pick<Awaited<ReturnType<typeof prepareFrameRenderSource>>, "sanitized" | "sourceVersion" | "sheets">;

/** A saved frame's render source and sheets for capture, read from disk:
 * exactly what the engine's thread composes for a frame sent with a version.
 * The frame's identity read, kept on this thread, stands in for the source
 * pipeline when it is of that version and nothing it read has changed. */
async function composeFrameSource(root: string, file: string, size: { width: number; height: number },
  canvas: Awaited<ReturnType<typeof readSharedCanvasContext>>["canvas"], deferTailwind: boolean,
  sourceVersion?: string): Promise<ComposedRender & { reused?: true }> {
  const kept = sourceVersion === undefined ? undefined : takeDesignFrame(root, designDirectoryNameFor(root), file);
  if (kept && kept.render.sourceVersion === sourceVersion && kept.context === designFrameIdentityContextOf(canvas, file)) {
    // One fingerprint per file per call: frames share most of their files.
    const fingerprints = await designReadScopeValue("design-dependency-fingerprints", async () => new Map<string, string | null>());
    const render = durableDesignDependenciesCurrent(kept.durable, fingerprints)
      ? await composeRetainedFrameRender(root, file, canvas, kept.render, { deferTailwind }) : null;
    if (render) {
      noteDesignFrameReused();
      return { ...render, reused: true };
    }
  }
  const design = designDirectory(root);
  const safe = await readSafeRegularFile(design, path.join(design, file), MAX_DESIGN_TEXT_BYTES);
  if (!safe) throw new Error("The frame source is unavailable or exceeds its limit.");
  return prepareFrameRenderSource(root, safe.body.toString("utf8"), size, undefined, undefined, file, canvas,
    { parts: true, deferTailwind });
}

/** A preparation worker's share of a compose: per frame and read-only. A
 * frame it can't compose is left to the engine's thread, which reports it. */
export async function composeDesignFrameSourcesInWorker(workspacePath: string,
  frames: ReadonlyArray<{ file: string; width: number; height: number; sourceVersion?: string }>, options: { deferTailwind: boolean }) {
  // An engine call's frames reach a worker one message at a time: they share one canvas read.
  const { canvas } = await designReadScopeValue(`canvas\0${path.resolve(workspacePath)}`, () => readSharedCanvasContext(workspacePath));
  const results: Array<{ file: string; sourceVersion: string; sanitized: string; sheets?: ComposedRender["sheets"]; reused?: true;
    lastGood?: string } | { file: string; error: string }> = [];
  for (const frame of frames) {
    try {
      const { sourceVersion, sanitized, sheets, reused } = await composeFrameSource(workspacePath, assertFrameFile(frame.file),
        { width: frame.width, height: frame.height }, canvas, options.deferTailwind, frame.sourceVersion);
      const lastGood = takeDesignComponentRenderForEngine(workspacePath, frame.file);
      results.push({ file: frame.file, sourceVersion, sanitized, ...(sheets ? { sheets } : {}), ...(reused ? { reused } : {}),
        ...(lastGood !== undefined ? { lastGood } : {}) });
    } catch (error) {
      takeDesignComponentRenderForEngine(workspacePath, frame.file);
      results.push({ file: frame.file, error: error instanceof Error ? error.message : "Could not compose this frame." });
    }
  }
  return results;
}

/** Frames sent with a version, composed on the preparation workers when they
 * are on. Not with App fonts (download state is per process) or during a
 * dependency capture, which must record its own reads. A worker's canvas may
 * be newer than this thread's; the version check below then reports the
 * frame stale, exactly as a source change would. */
async function composeInWorkers(root: string, canvas: Awaited<ReturnType<typeof readSharedCanvasContext>>["canvas"],
  frames: readonly Requested[], deferTailwind: boolean): Promise<Map<string, ComposedRender>> {
  const composed = new Map<string, ComposedRender>();
  const versioned = frames.filter((frame) => frame.sourceVersion !== undefined && canvas.frames[frame.file] && canvas.frame_info[frame.file]);
  if (designPreparationWorkerCount() === 0 || versioned.length < 2 || isDesignDependencyCaptureActive()) return composed;
  if (await designStyleSourcesUseFonts(root, canvas)) return composed;
  const sized = versioned.map(({ file, sourceVersion }) => ({ file, width: canvas.frames[file]!.w, height: canvas.frames[file]!.h, sourceVersion }));
  const mark = designComponentRenderMark();
  const results = await composeFrameSourcesInWorkers(root, sized, { deferTailwind });
  for (const result of results) {
    if (!("sanitized" in result)) continue;
    const { lastGood, ...render } = result;
    if (lastGood !== undefined) adoptDesignComponentRenderFromWorker(root, result.file, lastGood, mark);
    composed.set(result.file, render);
  }
  // The fallback is silent per frame, so a worker build that can't compose
  // would hide behind it: say so once, path-free.
  const handedOver = results.filter((result) => "error" in result && result.error === DESIGN_LAST_GOOD_ON_ENGINE).length;
  const left = sized.length - composed.size - handedOver;
  if (left > 0 && !composeFallbackNoticed) {
    composeFallbackNoticed = true;
    const first = results.find((result) => "error" in result && result.error !== DESIGN_LAST_GOOD_ON_ENGINE);
    console.warn(`[Zeros] Design compose workers left ${left} of ${sized.length} frames to the engine thread; first: ${
      first && "error" in first ? failure(new Error(first.error), root) : "a worker stopped"}`);
  }
  return composed;
}
let composeFallbackNoticed = false;

/** Compose saved frames for batch capture: every frame of a page folder links
 * the same bytes for its linked stylesheets and for each imported source
 * (whole, not pruned per frame), so the capture host parses them once. A
 * Tailwind source compiles utilities per frame and stays per frame. */
export function composeDesignThumbnailBatches(
  root: string,
  input: DesignThumbnailsRender,
  signal?: AbortSignal,
  /** Answers a frame sent without its version once that is known, so it needs no capture. */
  takeStored?: (frame: Frame) => Promise<boolean>,
): Promise<{ batches: DesignThumbnailBatch[]; stale: Frame[]; failed: Array<{ file: string; error: string }>; prepared: PreparedFrame[] }> {
  // One read scope per call: its frames share stylesheet, font and package reads.
  return withDesignReadScope(() => composeThumbnailBatchesInScope(root, input, signal, takeStored));
}

async function composeThumbnailBatchesInScope(
  root: string,
  input: DesignThumbnailsRender,
  signal?: AbortSignal,
  takeStored?: (frame: Frame) => Promise<boolean>,
): Promise<{ batches: DesignThumbnailBatch[]; stale: Frame[]; failed: Array<{ file: string; error: string }>; prepared: PreparedFrame[] }> {
  await assertThumbnailTarget(root, input);
  // Records are only as good as the catalog they came from: the caller's
  // revision, unchanged from before the first build to after the last.
  let prepared: PreparedFrame[] | null = input.frames.some((frame) => frame.sourceVersion === undefined)
    && catalogAt(root, input.catalogRevision) ? [] : null;
  const { canvas } = await readSharedCanvasContext(root);
  const catalog = readDesignStyleSourceCatalog(canvas);
  const tailwind = new Set(catalog.declarations.filter((declaration) => declaration.kind === "tailwind").map((declaration) => declaration.id));
  // Keyed by the sources a frame chooses: App fonts embeds the fonts those sources import.
  const whole = new Map<string, ReadonlyMap<string, string>>();
  const wholeSources = async (file: string) => {
    const key = JSON.stringify(frameStyleSourceIds(canvas, catalog, file));
    let sources = whole.get(key);
    if (!sources) {
      sources = new Map((await frameStyleSources(root, canvas, file, { build: true }))
        .map((source) => [source.id, source.css.replace(/<\/style/gi, "<\\/style")]));
      whole.set(key, sources);
    }
    return sources;
  };
  const stale: Frame[] = [];
  const failed: Array<{ file: string; error: string }> = [];
  const built: Array<{ index: number; frame: Frame; geometry: { w: number; h: number }; skeleton: string;
    parts: Part[]; tailwind: Array<{ part: number; source: string; candidates: readonly string[] }> }> = [];
  const pooled = await composeInWorkers(root, canvas, input.frames, batchTailwind());
  signal?.throwIfAborted();
  for (const [index, requested] of input.frames.entries()) {
    signal?.throwIfAborted();
    try {
      const file = assertFrameFile(requested.file);
      const geometry = canvas.frames[file];
      if (!geometry || !canvas.frame_info[file]) throw new Error("This frame is not on the canvas.");
      let render: ComposedRender;
      if (requested.sourceVersion === undefined) {
        const parts = await prepareRegisteredDesignFrameParts(root, file, canvas, { deferTailwind: batchTailwind() });
        prepared?.push(parts.frame as PreparedFrame);
        render = parts.render;
        if (await takeStored?.({ file, sourceVersion: render.sourceVersion })) continue;
      } else {
        render = pooled.get(file) ?? await composeFrameSource(root, file, { width: geometry.w, height: geometry.h }, canvas, batchTailwind(),
          requested.sourceVersion);
        if (render.sourceVersion !== requested.sourceVersion) {
          stale.push({ file, sourceVersion: render.sourceVersion });
          continue;
        }
      }
      const sheets = render.sheets ?? [];
      const pruned: Part[] = sheets.map(({ token, css, foreign }) => ({ token, css, ...(foreign ? { foreign } : {}) }));
      let parts = pruned;
      if (sheets.some((sheet) => sheet.source !== undefined && !tailwind.has(sheet.source))) {
        const sources = await wholeSources(file);
        parts = pruned.map((part, at) => {
          const source = sheets[at]!.source;
          return source !== undefined && !tailwind.has(source) ? { ...part, css: sources.get(source) ?? part.css } : part;
        });
        // A frame the canvas can draw is never refused for sharing: past the
        // budget it carries its own pruned CSS instead.
        if (distinctBytes(parts) > DESIGN_BATCH_CAPTURE_STYLESHEET_BYTES) parts = pruned;
      }
      built.push({ index, frame: { file, sourceVersion: render.sourceVersion }, geometry, skeleton: render.sanitized, parts,
        tailwind: sheets.flatMap((sheet, part) => sheet.source !== undefined && tailwind.has(sheet.source) && sheet.tailwindCandidates
          ? [{ part, source: sheet.source, candidates: sheet.tailwindCandidates }] : []) });
    } catch (error) {
      if (signal?.aborted) throw error;
      failed.push({ file: requested.file, error: failure(error, root) });
    }
  }
  const batchCss = new Map<string, string>();
  if (batchTailwind()) {
    const candidates = new Map<string, Set<string>>();
    for (const frame of built) for (const sheet of frame.tailwind) {
      const union = candidates.get(sheet.source) ?? new Set<string>();
      for (const candidate of sheet.candidates) union.add(candidate);
      candidates.set(sheet.source, union);
    }
    for (const [source, union] of candidates) {
      signal?.throwIfAborted();
      const css = await designTailwindBatchCss(root, canvas, source, union);
      if (css !== null) batchCss.set(source, css);
    }
  }
  const composed: Array<{ frame: Frame; item: Item; sheets: Map<string, string> }> = [];
  for (const { index, frame, geometry, skeleton, parts: own, tailwind: sheets } of built) {
    try {
      let parts = own;
      if (batchTailwind() && sheets.length) {
        // Tailwind was left uncompiled: the batch's sheet, or this frame's
        // own compile when the batch's could not be built or does not fit.
        const compileOwn = async () => {
          const filled = [...parts];
          for (const sheet of sheets) {
            const css = await designTailwindBatchCss(root, canvas, sheet.source, sheet.candidates);
            if (css === null) throw new Error("This frame's Tailwind CSS is too large to picture.");
            filled[sheet.part] = { ...filled[sheet.part]!, css };
          }
          return filled;
        };
        const shared = sheets.every((sheet) => batchCss.has(sheet.source))
          ? parts.map((part, at) => {
            const sheet = sheets.find((candidate) => candidate.part === at);
            return sheet ? { ...part, css: batchCss.get(sheet.source)! } : part;
          })
          : null;
        parts = shared && distinctBytes(shared) <= DESIGN_BATCH_CAPTURE_STYLESHEET_BYTES ? shared : await compileOwn();
      }
      const linked = new Map<string, string>();
      const html = linkSheets(themeRoot(skeleton, input.theme), parts, (css) => {
        const hash = sha256(css);
        linked.set(hash, css);
        return designCaptureSheetUrl(hash);
      });
      if (html.length > DESIGN_CAPTURE_HTML_BYTES) throw new Error("This frame is too large to picture.");
      composed.push({ frame, sheets: linked, item: {
        id: `f${index}`, html, maxDimension: input.maxDimension,
        viewport: {
          width: Math.max(1, Math.min(MAX_LAYOUT_SIDE, Math.ceil(geometry.w))),
          height: Math.max(1, Math.min(MAX_LAYOUT_SIDE, Math.ceil(geometry.h))),
        },
      } });
    } catch (error) {
      failed.push({ file: frame.file, error: failure(error, root) });
    }
  }
  // Split into requests the capture host admits: items, pixels and bytes.
  const batches: DesignThumbnailBatch[] = [];
  let current: { items: Item[]; frames: Map<string, Frame>; sheets: Map<string, string>; pixels: number; html: number; css: number } | null = null;
  const close = () => {
    if (current?.items.length) batches.push({
      request: { version: 1, revision: randomUUID(), colorScheme: input.colorScheme, stylesheets: Object.fromEntries(current.sheets), items: current.items },
      frames: current.frames,
    });
    current = null;
  };
  for (const { frame, item, sheets } of composed) {
    const pixels = item.maxDimension * item.maxDimension;
    const added = (target: NonNullable<typeof current>) =>
      [...sheets].reduce((total, [hash, css]) => total + (target.sheets.has(hash) ? 0 : css.length), 0);
    const own = [...sheets.values()].reduce((total, css) => total + css.length, 0);
    if (own > DESIGN_BATCH_CAPTURE_STYLESHEET_BYTES) {
      failed.push({ file: frame.file, error: "This frame's stylesheets are too large to picture." });
      continue;
    }
    if (current && (current.items.length >= DESIGN_BATCH_CAPTURE_MAX_ITEMS || current.pixels + pixels > DESIGN_BATCH_CAPTURE_PIXELS ||
      current.html + item.html.length > DESIGN_BATCH_CAPTURE_HTML_BYTES || current.css + added(current) > DESIGN_BATCH_CAPTURE_STYLESHEET_BYTES))
      close();
    current ??= { items: [], frames: new Map(), sheets: new Map(), pixels: 0, html: 0, css: 0 };
    current.css += added(current);
    for (const [hash, css] of sheets) current.sheets.set(hash, css);
    current.items.push(item);
    current.frames.set(item.id, frame);
    current.pixels += pixels;
    current.html += item.html.length;
  }
  close();
  if (prepared && !catalogAt(root, input.catalogRevision)) prepared = null;
  return { batches, stale, failed, prepared: prepared ?? [] };
}

function catalogAt(root: string, revision: string | undefined): boolean {
  if (revision === undefined) return false;
  try {
    return designCatalogRevision(inspectDesignCatalog(root, designDirectoryNameFor(root), { revision: false })) === revision;
  } catch {
    return false;
  }
}

function waitForCapacity(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const done = () => { signal?.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** POST one batch to the capture host. A busy host (429) is retried with
 * backoff within the batch deadline; closing the request ends the batch. */
export async function requestDesignBatchCapture(
  config: DesignCaptureConfig,
  request: DesignBatchCaptureRequest,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<DesignBatchCaptureReply> {
  const body = JSON.stringify(request);
  const deadline = Date.now() + DESIGN_BATCH_CAPTURE_TIMEOUT_MS;
  for (let delay = 100; ; delay = Math.min(delay * 2, 1_000)) {
    signal?.throwIfAborted();
    const response = await fetchImpl(`${config.url}/batch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      redirect: "error",
      body,
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(DESIGN_BATCH_CAPTURE_TIMEOUT_MS + 5_000)]),
    });
    if (response.status === 429 && Date.now() + delay < deadline) {
      await response.body?.cancel();
      await waitForCapacity(delay, signal);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(response.status === 429
        ? "Design capture capacity reached. Thumbnails wait for the active capture."
        : "Design capture host could not render these thumbnails.");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Design capture returned no thumbnails.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REPLY_BYTES) {
        await reader.cancel();
        throw new Error("Design capture returned too much data.");
      }
      chunks.push(value);
    }
    const reply = designBatchCaptureReplySchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (reply.revision !== request.revision) throw new Error("Design capture answered another batch.");
    return reply;
  }
}

let captureTail: Promise<void> = Promise.resolve();
/** The host captures one batch at a time. Batches composed meanwhile take
 * turns here rather than polling its busy reply; a cancelled one leaves the
 * line at once. */
export async function inCaptureTurn<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  const previous = captureTail;
  let release!: () => void;
  captureTail = new Promise<void>((resolve) => { release = resolve; });
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const abort = () => reject(signal!.reason);
      signal?.addEventListener("abort", abort, { once: true });
      void previous.then(() => { signal?.removeEventListener("abort", abort); resolve(); });
    });
    return await run();
  } finally {
    // One that left the line early gives its place on only when the one before it is done.
    void previous.then(release);
  }
}

/** design.thumbnails.render on one Local workspace. */
export async function renderDesignThumbnails(
  root: string,
  raw: unknown,
  deps: {
    signal?: AbortSignal;
    /** Picture data one reply carries before the rest is deferred; its first picture always fits. */
    replyBytes?: number;
    capture?: (request: DesignBatchCaptureRequest, signal?: AbortSignal) => Promise<DesignBatchCaptureReply>;
  } = {},
): Promise<DesignThumbnailsReply> {
  const input = designThumbnailsRenderSchema.parse(raw);
  const config = deps.capture ? null : resolveDesignCaptureConfig();
  const signal = deps.capture ? deps.signal : designHostSignal(deps.signal);
  if (!deps.capture && !config) throw new Error("No qualified Design capture host is available.");
  const capture = deps.capture ?? ((request, signal) => requestDesignBatchCapture(config!, request, signal));
  await assertThumbnailTarget(root, input);
  const { canvas } = await readSharedCanvasContext(root);
  const variant: DesignThumbnailVariant = { theme: input.theme, colorScheme: input.colorScheme, maxDimension: input.maxDimension };
  const pictures: DesignThumbnailsReply["pictures"] = [];
  const deferred: Frame[] = [];
  const replyBytes = Math.min(deps.replyBytes ?? DESIGN_THUMBNAILS_REPLY_DATA_BYTES, DESIGN_THUMBNAILS_REPLY_DATA_BYTES);
  let budget = replyBytes;
  const take = (frame: Frame, picture: { width: number; height: number; data: string }) => {
    if (picture.data.length > budget && (budget <= 0 || pictures.length > 0)) {
      deferred.push(frame);
      budget = 0;
      return;
    }
    budget -= picture.data.length;
    pictures.push({ ...frame, mimeType: "image/png", width: picture.width, height: picture.height, data: picture.data });
  };
  // A stored picture answers only when the host's pipeline is known exactly:
  // after an app update, the last pipeline seen is not the one drawing now.
  const current = await currentDesignThumbnailPipeline();
  const named = current.exact ? current.pipeline : null;
  const siblings = named === null ? [] : await designThumbnailSiblings(root, input.directoryId);
  const takeStored = async (frame: Frame) => {
    const id = named === null ? null : frameId(canvas, frame.file);
    const stored = id && await readDesignThumbnailVersion(root, input.directoryId, id, variant,
      { sourceVersion: frame.sourceVersion, pipeline: named! }, siblings);
    if (!stored) return false;
    take(frame, { width: stored.width, height: stored.height, data: stored.bytes.toString("base64") });
    return true;
  };
  const misses: Requested[] = [];
  for (const frame of input.frames) {
    signal?.throwIfAborted();
    if (frame.sourceVersion === undefined || !(await takeStored({ file: frame.file, sourceVersion: frame.sourceVersion }))) misses.push(frame);
  }
  const { batches, stale, failed, prepared } = misses.length === 0 ? { batches: [], stale: [], failed: [], prepared: [] }
    : await composeDesignThumbnailBatches(root, { ...input, frames: misses }, signal, takeStored);
  let pipeline: string | null = null;
  for (const batch of batches) {
    if (budget <= 0) {
      deferred.push(...batch.frames.values());
      continue;
    }
    const reply = await inCaptureTurn(signal, () => capture(batch.request, signal));
    signal?.throwIfAborted();
    const drawn = designThumbnailPipeline(reply.renderer);
    if (pipeline === null) {
      pipeline = drawn;
      await noteDesignThumbnailPipeline(drawn);
      if (named !== null && drawn !== named) {
        // The host draws with another pipeline than the one named at launch,
        // so the stored pictures answered so far are not current: ask again.
        for (const picture of pictures.splice(0)) deferred.push({ file: picture.file, sourceVersion: picture.sourceVersion });
        budget = replyBytes;
      }
    }
    const answered = new Map(reply.items.map((item) => [item.id, item]));
    const stores: Array<Promise<boolean>> = [];
    for (const [id, frame] of batch.frames) {
      const item = answered.get(id);
      if (!item) failed.push({ file: frame.file, error: "Design capture returned no picture for this frame." });
      else if ("error" in item) failed.push({ file: frame.file, error: failure(new Error(item.error), root) });
      // The reply names one pipeline, so pictures from a host that restarted between batches can't join it.
      else if (drawn !== pipeline) failed.push({ file: frame.file, error: "The capture renderer changed; try again." });
      else {
        // Stored before the reply, so a deferred picture is a store hit when asked for again.
        const stored = frameId(canvas, frame.file);
        if (stored) stores.push(storeDesignThumbnail(root, input.directoryId, stored, variant,
          { sourceVersion: frame.sourceVersion, pipeline: drawn, bytes: Buffer.from(item.data, "base64") }));
        take(frame, item);
      }
    }
    await Promise.all(stores);
  }
  return designThumbnailsReplySchema.parse({ pipeline: pipeline ?? named ?? DESIGN_THUMBNAIL_COMPOSER, pictures, stale, failed, deferred,
    ...(prepared.length ? { prepared } : {}) });
}

const READ_CONCURRENCY = 32;

/** design.thumbnails.read on one Local workspace: each frame's newest stored
 * picture, of any generation, for covers at open. Nothing is drawn. */
export async function readDesignThumbnails(root: string, raw: unknown): Promise<DesignThumbnailsReadReply> {
  const input = designThumbnailsReadSchema.parse(raw);
  await assertThumbnailTarget(root, input);
  const { canvas } = await readSharedCanvasContext(root);
  const variant: DesignThumbnailVariant = { theme: input.theme, colorScheme: input.colorScheme, maxDimension: input.maxDimension };
  const reply: DesignThumbnailsReadReply = { pipeline: (await currentDesignThumbnailPipeline()).pipeline, pictures: [], missing: [], deferred: [] };
  let budget = DESIGN_THUMBNAILS_REPLY_DATA_BYTES;
  for (let start = 0; start < input.frames.length; start += READ_CONCURRENCY) {
    const files = input.frames.slice(start, start + READ_CONCURRENCY).map((frame) => frame.file);
    if (budget === 0) {
      reply.deferred.push(...files);
      continue;
    }
    const stored = await Promise.all(files.map((file) => {
      const id = frameId(canvas, file);
      return id ? readStoredDesignThumbnail(root, input.directoryId, id, variant) : null;
    }));
    for (const [index, picture] of stored.entries()) {
      const file = files[index]!;
      const data = picture?.bytes.toString("base64");
      if (!picture || !data) reply.missing.push(file);
      else if (data.length > budget) {
        reply.deferred.push(file);
        budget = 0;
      } else {
        budget -= data.length;
        reply.pictures.push({ file, sourceVersion: picture.sourceVersion, pipeline: picture.pipeline, mimeType: "image/png",
          width: picture.width, height: picture.height, data });
      }
    }
  }
  return designThumbnailsReadReplySchema.parse(reply);
}
