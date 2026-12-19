import { createHash } from "node:crypto";
import type { DesignSurfaceCost } from "@zeros/protocol/design-surface";
import { designSurfaceCost } from "./surface-document";
import path from "node:path";
import postcss from "postcss";
import { designCssUrlReferences, designSrcsetReferences, rebaseDesignCssReferences } from "@zeros/design-web";
import type { DesignFrameInstances } from "@zeros/protocol/design-catalog";
import { expandDesignComponentsForRender, type ComponentHost, type DesignComponentOptionsFallback } from "./components";
import { parseDesignSource, sharedDesignParse, withSharedDesignParses } from "./shared-parse";
import {
  applyDesignSourceEdits,
  createDesignRuntimeScript,
  elementRecords,
  explicitDesignHeadEnd,
  insertDesignHeadMarkup,
  insertDesignRuntimeScript,
  sanitizeDesignFrameMarkup,
  type DesignSourceEdit,
} from "./source";
import { stripNonDesignOids, healDesignOids } from "./node-identities";
import {
  MAX_ASSET_BYTES,
  DESIGN_ASSET_MIME_TYPES,
  DESIGN_FONT_MIME_TYPES,
  safeLocalReference,
} from "./assets";
import {
  DesignRenderBudgetError,
  utf8Bytes,
  assertRenderByteLimit,
  MAX_DESIGN_TEXT_BYTES,
  MAX_INLINE_ASSET_BYTES_PER_FRAME,
  MAX_STYLESHEETS_PER_FRAME,
  MAX_SANITIZED_RENDER_BYTES,
  MAX_COMPOSED_FRAME_BYTES,
} from "./render-budget";
export interface PreparationHost<Canvas> extends ComponentHost {
  readCanvas(root: string): Promise<Canvas>;
  designComponentRegistry(canvas: Canvas): { files: ReadonlyMap<string, string> };
  frameStyleSources(root: string, canvas: Canvas, file: string, options: {
    html: string; stylesheetVariables: string[]; stylesheets: string[]; build: boolean; compileTailwind: boolean;
    tailwind?: { candidates?: readonly string[] };
  }): Promise<readonly { id: string; revision: string; css: string; bytes?: number; imageBytes?: number; tailwindCandidates?: readonly string[] }[]>;
  designTailwindVariables(css: string): string[];
  readSafeDesignBuffer: DesignRenderAssetReader;
  inspectSafeRegularFile(root: string, target: string, limit: number): Promise<{ size: number; modifiedAt: number } | null>;
  designDependencyFingerprint(body: Buffer | null): string | null;
  observeDesignFileDependency(root: string, dependency: { target: string; limit: number; fingerprint: string | null }): void;
}

/** Immutable snapshot readers can supply assets without materializing a tree. */
export type DesignRenderAssetReader = (directory: string, resolved: string) => Promise<Buffer | null>;
interface LinkedStylesheet {
  /** Unique within the frame: `data-zeros-sheet` on its placeholder. */
  token: string;
  css: string;
  variables?: readonly string[];
  /** Identity only: the size of CSS left empty here. */
  bytes?: number;
  /** Identity only: image bytes that CSS carries, when every image is known. */
  imageBytes?: number;
  /** The imported style source this placeholder stands for. */
  source?: string;
  /** The placeholder is inside <svg> or <math>, where a <link> is no stylesheet. */
  foreign?: true;
  /** A built Tailwind source: the candidates its utilities were compiled for. */
  tailwindCandidates?: readonly string[];
}

/** Zeros' seeded reset layer always precedes imported source layers. */
export const DESIGN_RESET_LAYER_ORDER =
  '<style data-zeros-layer-order="">@layer reset;</style>';

export interface FrameRenderOptions {
  /** Return only the generation; `sanitized` is then a skeleton whose
   * stylesheet placeholders are empty. Snapshots need no document. */
  identityOnly?: boolean;
  /** Build every stylesheet, as a document does, but return the skeleton and
   * the sheets for its placeholders instead of splicing them in. */
  parts?: boolean;
  /** Parts only: leave Tailwind sources uncompiled (empty CSS, with their
   * candidates), for a caller that compiles them once for many frames. */
  deferTailwind?: boolean;
  /** Identity only: also return what a capture of this version needs again
   * (composeRetainedFrameRender). */
  retain?: boolean;
  /** The variant a main component frame shows: a view of its source, so the
   * caller keeps the generation of the source without it. */
  variant?: string;
}

/** What an identity-only preparation built that a capture of the same
 * version needs again: all but the imported sources' CSS, which a capture
 * builds for itself. */
export interface RetainedFrameRender {
  skeleton: string;
  sourceVersion: string;
  expanded: string;
  linked: readonly LinkedStylesheet[];
  /** The imported sources' placeholder tokens, in order. */
  imported: readonly string[];
  /** The frame's Tailwind candidates, when a Tailwind source is declared. */
  tailwindCandidates?: readonly string[];
}

type FrameRenderParts = { sanitized: string; sourceVersion: string; surfaceCost: null; sheets: DesignFrameRenderSheet[] };

/** One stylesheet a skeleton placeholder (`data-zeros-sheet="token"`) stands for. */
export interface DesignFrameRenderSheet {
  token: string;
  css: string;
  /** Set for an imported style source; absent for a linked stylesheet. */
  source?: string;
  /** The placeholder is inside <svg> or <math>, where a <link> is no stylesheet. */
  foreign?: true;
  /** A built Tailwind source: the candidates its utilities were compiled for. */
  tailwindCandidates?: readonly string[];
}


export function createFramePreparer<CanvasDocument>(host: PreparationHost<CanvasDocument>) {
  const { designDirectoryNameFor, readCanvas, designComponentRegistry, frameStyleSources, designTailwindVariables,
    readSafeDesignBuffer, inspectSafeRegularFile, readSafeRegularFile, designDependencyFingerprint, observeDesignFileDependency } = host;

  function designDirectory(workspacePath: string): string {
    return path.join(
      workspacePath,
      ...designDirectoryNameFor(workspacePath).split("/"),
    );
  }
  function escapeAttribute(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }
  // Shared stylesheets. A linked stylesheet is prepared once per file revision
  // and page folder (references rebased to that folder, local raster assets
  // inlined), then frames receive it as a placeholder that carries its content
  // hash. Frame identity hashes the placeholders, so snapshots never build or
  // hash a full document per frame; documents splice the cached CSS back in.
  // Frames still receive inline <style> text: the sandboxed runtime reads
  // cssRules for the inspector, which a linked cross-origin sheet would forbid.

  interface PreparedStylesheet {
    /** CSS with `</style` escaped, ready to place inside a style element. */
    css: string;
    hash: string;
    assetBytes: number;
    variables: string[];
  }
  interface StylesheetCacheEntry {
    /** Each file the result depends on, with its size and mtime before reading. */
    dependencies: Array<{ file: string; signature: string; fingerprint: string | null; limit: number }>;
    prepared: PreparedStylesheet;
  }
  const MAX_PREPARED_STYLESHEETS = 64;
  const MAX_PREPARED_STYLESHEET_BYTES = 32 * 1024 * 1024;
  const preparedStylesheets = new Map<string, StylesheetCacheEntry>();
  let preparedStylesheetBytes = 0;
  const preparedStylesheetStats = { hits: 0, misses: 0 };

  async function fileSignature(directory: string, file: string): Promise<string> {
    const metadata = await inspectSafeRegularFile(directory, file, MAX_ASSET_BYTES);
    return metadata ? `${metadata.size}:${metadata.modifiedAt}` : "missing";
  }

  function evictPreparedStylesheet(key: string): void {
    const entry = preparedStylesheets.get(key);
    if (!entry) return;
    preparedStylesheets.delete(key);
    preparedStylesheetBytes -= entry.prepared.css.length;
  }

  /** Test hooks: cache effectiveness and isolation between cases. */
  function designStylesheetCacheStatsForTests(): { hits: number; misses: number } {
    return { ...preparedStylesheetStats };
  }
  function resetDesignStylesheetCacheForTests(): void {
    for (const key of [...preparedStylesheets.keys()]) evictPreparedStylesheet(key);
    preparedStylesheetStats.hits = 0;
    preparedStylesheetStats.misses = 0;
  }

  async function prepareStylesheet(
    directory: string,
    resolved: string,
    cssFile: string,
    entryFile: string,
    sources?: Readonly<Record<string, string>>,
    readAsset?: DesignRenderAssetReader,
  ): Promise<PreparedStylesheet | null> {
    // Immutable snapshot reads bring their own files; only live disk reads share.
    const cacheable = !sources && !readAsset;
    const key = `${resolved}\0${path.posix.dirname(entryFile)}`;
    if (cacheable) {
      const entry = preparedStylesheets.get(key);
      if (entry) {
        const current = await Promise.all(
          entry.dependencies.map(({ file }) => fileSignature(directory, file)),
        );
        if (current.every((signature, index) => signature === entry.dependencies[index]!.signature)) {
          for (const dependency of entry.dependencies)
            observeDesignFileDependency(directory, { target: dependency.file, limit: dependency.limit, fingerprint: dependency.fingerprint });
          preparedStylesheetStats.hits += 1;
          preparedStylesheets.delete(key);
          preparedStylesheets.set(key, entry);
          return entry.prepared;
        }
        evictPreparedStylesheet(key);
      }
    }
    preparedStylesheetStats.misses += 1;
    // Signatures are taken before each read, so a change during preparation
    // can only make the cached entry miss later, never serve stale content.
    const dependencies: StylesheetCacheEntry["dependencies"] = [];
    const signature = cacheable ? await fileSignature(directory, resolved) : "";
    const file = sources ? null : await readSafeRegularFile(directory, resolved, MAX_DESIGN_TEXT_BYTES);
    if (cacheable) dependencies.push({ file: resolved, signature, fingerprint: designDependencyFingerprint(file?.body ?? null), limit: MAX_DESIGN_TEXT_BYTES });
    const css = sources ? (sources[cssFile] ?? await host.readSnapshotText?.(cssFile) ?? null) : file?.body.toString("utf8") ?? null;
    if (css === null) return null;
    let rebased = css;
    try { rebased = rebaseDesignCssReferences(css, cssFile, entryFile); }
    catch { /* Lint reports malformed authored CSS; keep its repair preview. */ }
    const reader: DesignRenderAssetReader = async (assetDirectory, asset) => {
      const signature = cacheable ? await fileSignature(directory, asset) : "";
      const body = await (readAsset ?? readSafeDesignBuffer)(assetDirectory, asset);
      if (cacheable) dependencies.push({ file: asset, signature, fingerprint: designDependencyFingerprint(body), limit: MAX_ASSET_BYTES });
      return body;
    };
    const budget = { inlineAssetBytes: 0 };
    // Escape before asset inlining: postcss would otherwise rewrite a comment's
    // `</style` itself, changing the established `<\/style` form.
    const processed = await inlineCssLocalAssets(
      directory,
      rebased.replace(/<\/style/gi, "<\\/style"),
      budget,
      reader,
      entryFile,
    );
    const prepared: PreparedStylesheet = {
      css: processed,
      hash: createHash("sha256").update(processed).digest("hex").slice(0, 24),
      assetBytes: budget.inlineAssetBytes,
      variables: designTailwindVariables(processed),
    };
    if (cacheable && prepared.css.length <= MAX_PREPARED_STYLESHEET_BYTES) {
      preparedStylesheets.set(key, { dependencies, prepared });
      preparedStylesheetBytes += prepared.css.length;
      while (
        preparedStylesheets.size > MAX_PREPARED_STYLESHEETS ||
        preparedStylesheetBytes > MAX_PREPARED_STYLESHEET_BYTES
      ) {
        evictPreparedStylesheet(preparedStylesheets.keys().next().value!);
      }
    }
    return prepared;
  }

  /** Replace each local stylesheet link with an empty, hash-tagged placeholder. */
  async function linkLocalStylesheets(
    workspacePath: string,
    source: string,
    sources?: Readonly<Record<string, string>>,
    readAsset?: DesignRenderAssetReader,
    entryFile = "",
  ): Promise<{ html: string; sheets: LinkedStylesheet[]; assetBytes: number; headEnd?: number }> {
    const directory = designDirectory(workspacePath);
    const document = parseDesignSource(source);
    const links = elementRecords(document)
      .map(({ element }) => element)
      .filter((element) => {
        if (element.tagName !== "link" || !element.sourceCodeLocation) {
          return false;
        }
        const rel =
          element.attrs.find((attribute) => attribute.name === "rel")?.value ??
          "";
        return rel
          .split(/\s+/)
          .some((token) => token.toLowerCase() === "stylesheet");
      });
    if (links.length > MAX_STYLESHEETS_PER_FRAME) {
      throw new DesignRenderBudgetError(
        `A frame may link at most ${MAX_STYLESHEETS_PER_FRAME} stylesheets.`,
      );
    }
    const edits: DesignSourceEdit[] = [];
    const sheets: LinkedStylesheet[] = [];
    let assetBytes = 0;
    let resultBytes = utf8Bytes(source);
    for (const [index, element] of links.entries()) {
      const location = element.sourceCodeLocation!;
      const href =
        element.attrs.find((attribute) => attribute.name === "href")?.value ?? "";
      const resolved = safeLocalReference(directory, href, entryFile);
      let replacement = "";
      if (resolved?.toLowerCase().endsWith(".css")) {
        const cssFile = path.relative(directory, resolved).split(path.sep).join("/");
        const prepared = await prepareStylesheet(directory, resolved, cssFile, entryFile, sources, readAsset);
        if (prepared) {
          assetBytes += prepared.assetBytes;
          if (assetBytes > MAX_INLINE_ASSET_BYTES_PER_FRAME) {
            throw new DesignRenderBudgetError(
              "Local assets exceeded the 12 MiB per-frame inline budget.",
            );
          }
          const token = `${index}-${prepared.hash}`;
          sheets.push({ token, css: prepared.css, variables: prepared.variables,
            ...(element.namespaceURI === "http://www.w3.org/1999/xhtml" ? {} : { foreign: true as const }) });
          replacement = `<style data-zeros-source="${escapeAttribute(cssFile)}" data-zeros-sheet="${token}"></style>`;
          resultBytes += utf8Bytes(prepared.css);
        }
      }
      resultBytes +=
        utf8Bytes(replacement) -
        utf8Bytes(source.slice(location.startOffset, location.endOffset));
      if (resultBytes > MAX_SANITIZED_RENDER_BYTES) {
        throw new DesignRenderBudgetError(
          "Linked styles exceeded the 15 MiB per-frame render limit.",
        );
      }
      edits.push({
        start: location.startOffset,
        end: location.endOffset,
        text: replacement,
      });
    }
    const headEnd = explicitDesignHeadEnd(document);
    const html = applyDesignSourceEdits(source, edits);
    return headEnd !== undefined && edits.every((edit) => edit.start >= headEnd)
      ? { html, sheets, assetBytes, headEnd }
      : { html, sheets, assetBytes };
  }

  /** In-flight text of a linked Design stylesheet, processed exactly as its
   * saved form renders for frames beside `entryFile`: references rebased and
   * local assets inlined. Null when nothing renderable remains. */
  async function prepareDesignStylesheetPreview(
    workspacePath: string,
    cssFile: string,
    css: string,
    entryFile: string,
  ): Promise<string | null> {
    const directory = designDirectory(workspacePath);
    const resolved = path.join(directory, ...cssFile.split("/"));
    const prepared = await prepareStylesheet(directory, resolved, cssFile, entryFile, {
      [cssFile]: css,
    });
    return prepared?.css ?? null;
  }

  /** Put each sheet's CSS inside its empty placeholder. Sanitizing edits the
   * skeleton by source location, so placeholders survive byte for byte. */
  function spliceStylesheets(skeleton: string, sheets: readonly LinkedStylesheet[]): string {
    let result = skeleton;
    for (const sheet of sheets) {
      const marker = result.indexOf(`data-zeros-sheet="${sheet.token}"`);
      const close = marker < 0 ? -1 : result.indexOf("></style>", marker);
      if (close < 0) continue;
      result = `${result.slice(0, close + 1)}${sheet.css}${result.slice(close + 1)}`;
    }
    return result;
  }

  function designAssetMimeType(reference: string): string | null {
    const pathname = reference.trim().split(/[?#]/, 1)[0] ?? "";
    return DESIGN_ASSET_MIME_TYPES[path.extname(pathname).toLowerCase()] ?? null;
  }

  /** CSS may also embed fonts, for @font-face `src`; HTML attributes may not. */
  function designCssAssetMimeType(reference: string): string | null {
    const pathname = reference.trim().split(/[?#]/, 1)[0] ?? "";
    return designAssetMimeType(reference) ?? DESIGN_FONT_MIME_TYPES[path.extname(pathname).toLowerCase()] ?? null;
  }

  async function inlineCssUrlValue(
    directory: string,
    value: string,
    budget: { inlineAssetBytes: number },
    readAsset: DesignRenderAssetReader = readSafeDesignBuffer,
    sourceFile = "",
  ): Promise<string> {
    const matches = designCssUrlReferences(value);
    let result = value;
    let resultBytes = utf8Bytes(value);
    for (const match of matches.reverse()) {
      const reference = match.url;
      const mimeType = designCssAssetMimeType(reference);
      const resolved = mimeType ? safeLocalReference(directory, reference, sourceFile) : null;
      if (!resolved || !mimeType) continue;
      const data = await readAsset(directory, resolved);
      if (!data || data.length > MAX_ASSET_BYTES) continue;
      if (
        budget.inlineAssetBytes + data.length >
        MAX_INLINE_ASSET_BYTES_PER_FRAME
      ) {
        throw new DesignRenderBudgetError(
          "Local assets exceeded the 12 MiB per-frame inline budget.",
        );
      }
      budget.inlineAssetBytes += data.length;
      const start = match.functionStart;
      const replacement = `url("data:${mimeType};base64,${data.toString("base64")}")`;
      resultBytes += utf8Bytes(replacement) - utf8Bytes(value.slice(start, match.functionEnd));
      if (resultBytes > MAX_SANITIZED_RENDER_BYTES) {
        throw new DesignRenderBudgetError(
          "Inlined CSS exceeded the 15 MiB per-frame render limit.",
        );
      }
      result = `${result.slice(0, start)}${replacement}${result.slice(match.functionEnd)}`;
    }
    return result;
  }

  async function inlineCssLocalAssets(
    directory: string,
    source: string,
    budget: { inlineAssetBytes: number },
    readAsset?: DesignRenderAssetReader,
    sourceFile = "",
  ): Promise<string> {
    let root: postcss.Root;
    try {
      root = postcss.parse(source);
    } catch {
      return source;
    }
    const declarations: postcss.Declaration[] = [];
    root.walkDecls((declaration) => {
      declarations.push(declaration);
    });
    for (const declaration of declarations) {
      declaration.value = await inlineCssUrlValue(
        directory,
        declaration.value,
        budget,
        readAsset,
        sourceFile,
      );
    }
    const result = root.toString();
    assertRenderByteLimit(
      result,
      MAX_SANITIZED_RENDER_BYTES,
      "Inlined CSS exceeded the 15 MiB per-frame render limit.",
    );
    return result;
  }

  async function inlineLocalAssets(
    workspacePath: string,
    source: string,
    readAsset: DesignRenderAssetReader = readSafeDesignBuffer,
    sourceFile = "",
    /** Assets already inlined into this frame's shared stylesheets. */
    initialAssetBytes = 0,
  ): Promise<string> {
    const directory = designDirectory(workspacePath);
    const document = parseDesignSource(source);
    const edits: Array<{ start: number; end: number; text: string }> = [];
    const budget = { inlineAssetBytes: initialAssetBytes };
    let resultBytes = utf8Bytes(source);
    const reserveEdit = (start: number, end: number, text: string) => {
      resultBytes += utf8Bytes(text) - utf8Bytes(source.slice(start, end));
      if (resultBytes > MAX_SANITIZED_RENDER_BYTES) {
        throw new DesignRenderBudgetError(
          "Inlined assets exceeded the 15 MiB per-frame render limit.",
        );
      }
      edits.push({ start, end, text });
    };
    for (const { element } of elementRecords(document)) {
      if (
        element.tagName === "style" &&
        element.sourceCodeLocation?.startTag &&
        element.sourceCodeLocation.endTag
      ) {
        const start = element.sourceCodeLocation.startTag.endOffset;
        const end = element.sourceCodeLocation.endTag.startOffset;
        const css = source.slice(start, end);
        const inlined = await inlineCssLocalAssets(directory, css, budget, readAsset, sourceFile);
        if (inlined !== css) reserveEdit(start, end, inlined);
      }
      for (const attribute of element.attrs) {
        if (attribute.name === "style") {
          const location = element.sourceCodeLocation?.attrs?.[attribute.name];
          if (!location) continue;
          const inlined = await inlineCssUrlValue(
            directory,
            attribute.value,
            budget,
            readAsset,
            sourceFile,
          );
          if (inlined !== attribute.value) {
            reserveEdit(
              location.startOffset,
              location.endOffset,
              `style="${escapeAttribute(inlined)}"`,
            );
          }
          continue;
        }
        if (attribute.name === "srcset") {
          const location = element.sourceCodeLocation?.attrs?.[attribute.name];
          if (!location) continue;
          let value = attribute.value;
          for (const reference of designSrcsetReferences(value).reverse()) {
            const mimeType = designAssetMimeType(reference.url);
            const resolved = mimeType ? safeLocalReference(directory, reference.url, sourceFile) : null;
            if (!mimeType || !resolved) continue;
            const data = await readAsset(directory, resolved);
            if (!data || data.length > MAX_ASSET_BYTES) continue;
            if (budget.inlineAssetBytes + data.length > MAX_INLINE_ASSET_BYTES_PER_FRAME)
              throw new DesignRenderBudgetError("Local assets exceeded the 12 MiB per-frame inline budget.");
            budget.inlineAssetBytes += data.length;
            value = value.slice(0, reference.start) + `data:${mimeType};base64,${data.toString("base64")}` + value.slice(reference.end);
          }
          if (value !== attribute.value) reserveEdit(location.startOffset, location.endOffset, `srcset="${escapeAttribute(value)}"`);
          continue;
        }
        if (attribute.name !== "src" && attribute.name !== "poster") continue;
        const mimeType = designAssetMimeType(attribute.value);
        const resolved = mimeType
          ? safeLocalReference(directory, attribute.value, sourceFile)
          : null;
        const location = element.sourceCodeLocation?.attrs?.[attribute.name];
        if (!resolved || !location || !mimeType) continue;
        const data = await readAsset(directory, resolved);
        if (!data || data.length > MAX_ASSET_BYTES) continue;
        if (
          budget.inlineAssetBytes + data.length >
          MAX_INLINE_ASSET_BYTES_PER_FRAME
        ) {
          throw new DesignRenderBudgetError(
            "Local assets exceeded the 12 MiB per-frame inline budget.",
          );
        }
        budget.inlineAssetBytes += data.length;
        reserveEdit(
          location.startOffset,
          location.endOffset,
          `${attribute.name}="data:${mimeType};base64,${data.toString("base64")}"`,
        );
      }
    }
    let result = source;
    for (const edit of edits.sort((left, right) => right.start - left.start)) {
      result = `${result.slice(0, edit.start)}${edit.text}${result.slice(edit.end)}`;
    }
    assertRenderByteLimit(
      result,
      MAX_SANITIZED_RENDER_BYTES,
      "Inlined assets exceeded the 15 MiB per-frame render limit.",
    );
    return result;
  }

  /** Imported repository styles come first in head, so the frame's own CSS
   * overrides them. An unreadable canvas leaves the frame on its own styles. */
  async function importedStylesheets(
    workspacePath: string,
    entryFile: string,
    canvas: CanvasDocument | undefined,
    html: string,
    linked: readonly LinkedStylesheet[],
    identityOnly: boolean,
    compileTailwind = true,
    tailwind?: { candidates?: readonly string[] },
  ): Promise<{ markup: string; sheets: LinkedStylesheet[] }> {
    const document = canvas ?? (await readCanvas(workspacePath).catch(() => null));
    if (!document) return { markup: "", sheets: [] };
    const sheets: LinkedStylesheet[] = [];
    let markup = "";
    // Each imported source is pruned to what this frame can use, including the
    // fonts and variables the frame's own stylesheets name.
    const sources = await frameStyleSources(workspacePath, document, entryFile, {
      html,
      stylesheetVariables: linked.flatMap((sheet) => sheet.variables ?? []),
      stylesheets: linked.map((sheet) => sheet.css),
      build: !identityOnly,
      compileTailwind,
      tailwind,
    });
    for (const [index, source] of sources.entries()) {
      const token = `s${index}-${source.revision}`;
      sheets.push({ token, css: source.css.replace(/<\/style/gi, "<\\/style"), source: source.id,
        ...(source.tailwindCandidates ? { tailwindCandidates: source.tailwindCandidates } : {}),
        ...(source.bytes === undefined ? {} : { bytes: source.bytes }),
        ...(source.imageBytes === undefined ? {} : { imageBytes: source.imageBytes }) });
      markup += `<style data-zeros-style-source="${source.id}" data-zeros-sheet="${token}"></style>`;
    }
    // Imported sources come first in head, so their layers (Tailwind's
    // `theme, base, components, utilities`) would otherwise precede the `reset`
    // layer every seeded tokens.css declares, and a later-declared layer wins.
    // Naming `reset` first keeps it the weakest layer for every directory,
    // including those created before this ordering, without editing tokens.css.
    if (markup) markup = `${DESIGN_RESET_LAYER_ORDER}${markup}`;
    return { markup, sheets };
  }

  function frameRenderParts(skeleton: string, sourceVersion: string, sheets: readonly LinkedStylesheet[]): FrameRenderParts {
    // The same size bound a document has, so parts fail where documents fail.
    const bytes = sheets.reduce((total, sheet) => total + utf8Bytes(sheet.css), utf8Bytes(skeleton));
    if (bytes > MAX_SANITIZED_RENDER_BYTES)
      throw new DesignRenderBudgetError("Sanitized frame HTML exceeded the 15 MiB per-frame render limit.");
    return { sanitized: skeleton, sourceVersion, surfaceCost: null,
      sheets: sheets.map(({ token, css, source, foreign, tailwindCandidates }) => ({ token, css, ...(source === undefined ? {} : { source }),
        ...(foreign ? { foreign } : {}), ...(tailwindCandidates ? { tailwindCandidates } : {}) })) };
  }

  /** A capture's parts from a retained identity read: its skeleton and linked
   * sheets, with the imported sources built for this frame now. The caller
   * has checked that every file the read saw is unchanged; null when the
   * imported sources no longer match the skeleton's placeholders. */
  async function composeRetainedFrameRender(workspacePath: string, entryFile: string, canvas: CanvasDocument,
    retained: RetainedFrameRender, options: { deferTailwind?: boolean } = {}): Promise<FrameRenderParts | null> {
    const imported = await importedStylesheets(workspacePath, entryFile, canvas, retained.expanded, retained.linked, false,
      !options.deferTailwind, { candidates: retained.tailwindCandidates });
    if (imported.sheets.length !== retained.imported.length ||
      imported.sheets.some((sheet, index) => sheet.token !== retained.imported[index])) return null;
    return frameRenderParts(retained.skeleton, retained.sourceVersion, [...imported.sheets, ...retained.linked]);
  }

  function prepareFrameRenderSource(
    workspacePath: string,
    source: string,
    viewport: { width: number; height: number },
    sources?: Readonly<Record<string, string>>,
    readAsset?: DesignRenderAssetReader,
    entryFile = "",
    canvas?: CanvasDocument,
    options: FrameRenderOptions = {},
  ): Promise<{ sanitized: string; sourceVersion: string; surfaceCost: DesignSurfaceCost | null; sheets?: DesignFrameRenderSheet[];
    retained?: RetainedFrameRender; componentOptions?: DesignComponentOptionsFallback; instances?: DesignFrameInstances }> {
    return withSharedDesignParses(() =>
      prepareSharedFrameRenderSource(workspacePath, source, viewport, sources, readAsset, entryFile, canvas, options));
  }

  async function prepareSharedFrameRenderSource(
    workspacePath: string,
    source: string,
    viewport: { width: number; height: number },
    sources: Readonly<Record<string, string>> | undefined,
    readAsset: DesignRenderAssetReader | undefined,
    entryFile: string,
    canvas: CanvasDocument | undefined,
    options: FrameRenderOptions,
  ): Promise<{ sanitized: string; sourceVersion: string; surfaceCost: DesignSurfaceCost | null; sheets?: DesignFrameRenderSheet[];
    retained?: RetainedFrameRender; componentOptions?: DesignComponentOptionsFallback; instances?: DesignFrameInstances }> {
    assertRenderByteLimit(
      source,
      MAX_DESIGN_TEXT_BYTES,
      "Authored frame HTML exceeded the 2 MiB source limit.",
    );
    const expansion = await expandDesignComponentsForRender(host, workspacePath, healDesignOids(source).html, sources, entryFile,
      { ...(canvas ? { registry: designComponentRegistry(canvas).files } : {}), ...(options.variant ? { variant: options.variant } : {}) },
      !options.identityOnly);
    const expanded = expansion.html;
    const componentOptions = {
      ...(expansion.componentOptions ? { componentOptions: expansion.componentOptions } : {}),
      ...(expansion.instances ? { instances: expansion.instances } : {}),
    };
    assertRenderByteLimit(
      expanded,
      MAX_SANITIZED_RENDER_BYTES,
      "Expanded components exceeded the 15 MiB per-frame render limit.",
    );
    const linked = await linkLocalStylesheets(
      workspacePath,
      expanded,
      sources,
      readAsset,
      entryFile,
    );
    // Tailwind needs classes from the expanded frame and variables read by its
    // linked sheets. The latter are extracted once per prepared stylesheet.
    const tailwind: { candidates?: readonly string[] } = {};
    const imported = await importedStylesheets(workspacePath, entryFile, canvas, expanded,
      linked.sheets, options.identityOnly === true, !(options.parts && options.deferTailwind), tailwind);
    const withImported = !imported.markup
      ? linked.html
      : linked.headEnd === undefined
        ? insertDesignHeadMarkup(linked.html, imported.markup)
        : `${linked.html.slice(0, linked.headEnd)}${imported.markup}${linked.html.slice(linked.headEnd)}`;
    const inlined = await inlineLocalAssets(
      workspacePath,
      withImported,
      readAsset,
      entryFile,
      linked.assetBytes,
    );
    const safe = sanitizeDesignFrameMarkup(inlined);
    const stripped = stripNonDesignOids(safe);
    const skeleton = stripped.html;
    // Placeholders carry each stylesheet's content hash, so the generation
    // still changes with any stylesheet or asset it depends on.
    const sourceVersion = createHash("sha256")
      .update(source)
      .update("\0")
      .update(skeleton)
      .update("\0")
      .update(`${viewport.width}x${viewport.height}`)
      .digest("hex")
      .slice(0, 24);
    const sheets = [...imported.sheets, ...linked.sheets];
    if (options.identityOnly) {
      // Splicing fills empty placeholders, so the document's size is known
      // without building it; identity and document fail the same frames.
      const bytes = sheets.reduce((total, sheet) => total + (sheet.bytes ?? utf8Bytes(sheet.css)), utf8Bytes(skeleton));
      if (bytes > MAX_SANITIZED_RENDER_BYTES) {
        throw new DesignRenderBudgetError("Sanitized frame HTML exceeded the 15 MiB per-frame render limit.");
      }
      // Removing data-oid attributes changes no element, and no image data
      // unless a removed value could spell some: the sanitized tree, already
      // parsed, then counts for the skeleton's.
      const tree = stripped.removed.every((text) => !/data:image|[\\&]/i.test(text)) ? sharedDesignParse(safe) : undefined;
      return { sanitized: skeleton, sourceVersion, surfaceCost: designSurfaceCost(skeleton, sheets, tree), ...componentOptions,
        ...(options.retain ? { retained: { skeleton, sourceVersion, expanded, linked: linked.sheets,
          imported: imported.sheets.map((sheet) => sheet.token), ...(tailwind.candidates ? { tailwindCandidates: tailwind.candidates } : {}) } } : {}) };
    }
    if (options.parts) return frameRenderParts(skeleton, sourceVersion, sheets);
    const sanitized = spliceStylesheets(skeleton, sheets);
    assertRenderByteLimit(
      sanitized,
      MAX_SANITIZED_RENDER_BYTES,
      "Sanitized frame HTML exceeded the 15 MiB per-frame render limit.",
    );
    return { sanitized, sourceVersion, surfaceCost: designSurfaceCost(sanitized), ...componentOptions };
  }

  async function composeFrameSrcDoc(
    workspacePath: string,
    source: string,
    viewport: { width: number; height: number },
    entryFile = "",
    variant?: string,
    /** The source's own generation, when the caller knows it for these bytes. */
    knownSourceVersion?: string | null,
  ): Promise<{ sourceVersion: string; srcDoc: string }> {
    const rendered = await prepareFrameRenderSource(
      workspacePath,
      source,
      viewport,
      undefined,
      undefined,
      entryFile,
      undefined,
      variant ? { variant } : {},
    );
    const { sanitized } = rendered;
    // A variant is a view of the source: its document keeps the source's generation.
    const sourceVersion = !variant ? rendered.sourceVersion : knownSourceVersion
      ?? (await prepareFrameRenderSource(workspacePath, source, viewport, undefined, undefined, entryFile, undefined, { identityOnly: true })).sourceVersion;
    const runtime = createDesignRuntimeScript(sourceVersion);
    const csp =
      `<meta http-equiv="Content-Security-Policy" ` +
      `content="default-src 'none'; script-src ${runtime.cspSource}; ` +
      `style-src 'unsafe-inline'; img-src data: blob:; font-src data:; ` +
      `connect-src 'none'; worker-src 'none'; frame-src 'none'; ` +
      `object-src 'none'; base-uri 'none'; form-action 'none';">`;
    const withPolicy = insertDesignHeadMarkup(sanitized, csp);
    const srcDoc = insertDesignRuntimeScript(withPolicy, sourceVersion).html;
    assertRenderByteLimit(
      srcDoc,
      MAX_COMPOSED_FRAME_BYTES,
      "Runtime-enabled frame HTML exceeded the 16 MiB render limit.",
    );
    return {
      sourceVersion,
      srcDoc,
    };
  }
  return { prepareFrameRenderSource, prepareDesignStylesheetPreview, composeRetainedFrameRender, composeFrameSrcDoc,
    designStylesheetCacheStatsForTests, resetDesignStylesheetCacheForTests };
}
