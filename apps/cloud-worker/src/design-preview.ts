import { createHash } from "node:crypto";
import { DesignPictureCache } from "@zeros/design-runtime/preview-cache";
import { PreviewDependencies } from "@zeros/design-runtime/preview-dependencies";
import { extname } from "node:path";
import { previewScene, previewStyles, registeredFrameSource } from "@zeros/design-runtime/canvas-file";
import { designComponentRegistry } from "@zeros/design-runtime/component-registry";
import { parseDesignManifest } from "@zeros/design-runtime/manifest";
import { designStyleSourcePathError } from "@zeros/design-runtime/style-source-path";
import { DESIGN_ASSET_MIME_TYPES, DESIGN_FONT_MIME_TYPES, MAX_ASSET_BYTES } from "@zeros/design-runtime/assets";
import { MAX_DESIGN_TEXT_BYTES } from "@zeros/design-runtime/render-budget";
import { DesignSourceConflict } from "@zeros/design-runtime/source-store";
import { DESIGN_LIMITS, type DesignPreviewCatalog, type DesignPreviewImage, type DesignPreviewRequest } from "@zeros/protocol/cloud-design";
import { sanitizeDesignDirectoryName } from "@zeros/protocol/design-path";
import type { FileService } from "./workspace/files";

export interface PreviewHost {
  capture(html: string, viewport: { width: number; height: number }, signal: AbortSignal): Promise<Buffer>;
  dispose(): Promise<void>;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function registration(files: FileService, directory: string) {
  const manifest = parseDesignManifest(await files.readDesignText(`${directory}/meta/design.toml`));
  if (manifest?.version !== 3) throw new Error("Unsupported Design registration.");
  const canvas = await files.readDesignText(`${directory}/meta/${manifest.canvas}`);
  return { directoryId: manifest.id, revision: digest(canvas), canvas };
}

async function catalog(files: FileService, check: () => void): Promise<DesignPreviewCatalog> {
  const directories: DesignPreviewCatalog["directories"] = [];
  let bytes = 0;
  for (const directory of await files.designDirectories()) {
    check();
    if (sanitizeDesignDirectoryName(directory) !== directory || directory.includes(":") || directory.length > 512) continue;
    try {
      const { canvas, ...identity } = await registration(files, directory);
      const { pages } = previewScene(canvas);
      const entry = { directory, ...identity, pages };
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      directories.push(entry);
    } catch { continue; } // A broken registration must not hide another directory.
    if (bytes > DESIGN_LIMITS.bytes - 1024) throw new Error("Design catalog too large.");
  }
  return { directories };
}

/** Resolve only dependencies requested by shared preparation, scoped to this registration.
 * A component or stylesheet cannot traverse an alias, even to another checkout file. */
function snapshot(files: FileService, directory: string, check: () => void) {
  const dependencies = new PreviewDependencies();
  const reads = new Map<string, Promise<Buffer | null>>();
  let remaining = 24 * 1024 * 1024;
  const read = async (relative: string, limit: number) => {
    check();
    if (relative.split("/").some(part => !part || part === "." || part === ".." || part === ".git") || relative.includes("\\")) return null;
    const path = directory ? `${directory}/${relative}` : relative;
    const file = await files.checked.file(path).catch(() => null);
    if (!file) return null;
    try {
      try { await files.checked.assertExact(file, path); } catch { return null; }
      const { size } = await file.stat();
      if (size > limit || size > remaining) throw new Error("Design dependency too large.");
      remaining -= size;
      const buffer = Buffer.alloc(size + 1);
      const { bytesRead } = await file.read(buffer);
      await files.checked.assertExact(file, path);
      if (bytesRead !== size) throw new DesignSourceConflict();
      return buffer.subarray(0, size);
    } finally { await file.close(); }
  };
  function once(path: string, limit: number) {
    const known = reads.get(path);
    if (known) return known;
    if (reads.size >= 384) throw new Error("Too many Design dependencies.");
    const pending = read(path, limit).then(bytes => {
      dependencies.record(path, limit, bytes);
      return bytes;
    });
    reads.set(path, pending);
    return pending;
  }
  return {
    dependencies, read,
    sources: Object.create(null) as Record<string, string>,
    async readText(path: string) {
      if (!/\.(css|html)$/i.test(path)) return null;
      return (await once(path, MAX_DESIGN_TEXT_BYTES))?.toString("utf8") ?? null;
    },
    async readAsset(path: string) {
      const extension = extname(path).toLowerCase();
      if (!Object.hasOwn(DESIGN_ASSET_MIME_TYPES, extension) && !Object.hasOwn(DESIGN_FONT_MIME_TYPES, extension)) return null;
      return once(path, MAX_ASSET_BYTES);
    },
  };
}

/** One preparation/capture at a time across all direct sockets. Queue entries hold
 * only request metadata. No leases, files or browser work survive cancellation. */
export class DesignPreviews {
  private tail = Promise.resolve();
  private pending = 0;
  private readonly stop = new AbortController();
  private readonly pictures = new DesignPictureCache<DesignPreviewImage & {
    design: PreviewDependencies; repository: PreviewDependencies;
  }>();

  constructor(private readonly host: PreviewHost) {}

  async run(files: FileService, request: DesignPreviewRequest, live: () => boolean, signal: AbortSignal):
    Promise<DesignPreviewCatalog | DesignPreviewImage | { revision: string; unchanged: true }> {
    if (this.pending >= DESIGN_LIMITS.pending) throw new Error("Design busy.");
    this.pending++;
    const deadline = AbortSignal.any([signal, this.stop.signal, AbortSignal.timeout(DESIGN_LIMITS.timeoutMs - 1000)]);
    const check = () => { deadline.throwIfAborted(); if (!live()) throw new Error("Design session ended."); };
    const next = this.tail.then(async () => {
      check();
      if (request.op === "design.preview.catalog") return catalog(files, check);
      const { directory, directoryId, frameId, revision } = request.params;
      const identity = await registration(files, directory);
      if (identity.directoryId !== directoryId || identity.revision !== revision) throw new DesignSourceConflict();
      const { workspaceId, repository, knownRevision } = request.params;
      const key = JSON.stringify([workspaceId, repository, directory, directoryId, revision, frameId]);
      const cached = this.pictures.get(key);
      if (cached && await cached.design.matches(snapshot(files, directory, check).read) &&
          await cached.repository.matches(snapshot(files, "", check).read)) {
        check();
        return knownRevision === cached.revision ? { revision: cached.revision, unchanged: true as const }
          : { revision: cached.revision, png: cached.png };
      }
      const file = registeredFrameSource(identity.canvas, frameId);
      const { components, pages } = previewScene(identity.canvas);
      const frame = pages.flatMap(page => page.frames).find(item => item.id === frameId)!;
      const viewport = { width: Math.round(frame.width), height: Math.round(frame.height) };
      if (viewport.width * viewport.height > 16_777_216) throw new Error("Frame too large.");
      const inputs = snapshot(files, directory, check);
      const repo = snapshot(files, "", check);
      const source = await inputs.readText(file);
      if (source === null) throw new Error("Frame missing.");
      const styles = previewStyles(identity.canvas, frameId);
      const { createSnapshotRuntime } = await import("@zeros/design-runtime/snapshot-runtime");
      const runtime = createSnapshotRuntime({
        ...inputs, registry: designComponentRegistry({ frame_info: components }).files,
        async frameStyleSources(_root, _canvas, _file, options) {
          const sheets = [];
          let bytes = 0;
          const read = (path: string) => designStyleSourcePathError(path) ? Promise.resolve(null) : repo.readText(path);
          for (const { id, kind, path } of styles) {
            // Never invoke a repository build command or load a checkout plugin.
            if (kind !== "css" && kind !== "tailwind") continue;
            const content = await read(path);
            if (!content) continue;
            let css = content;
            if (kind === "tailwind") {
              const { compileDesignTailwind, designTailwindCandidates } = await import("@zeros/design-runtime/style-tailwind");
              const compiler = await compileDesignTailwind({ file: path, content }, read);
              css = compiler.build(designTailwindCandidates(options.html, options.stylesheetVariables));
            }
            bytes += Buffer.byteLength(css);
            if (bytes > MAX_DESIGN_TEXT_BYTES) throw new Error("Design styles too large.");
            sheets.push({ id, css, revision: digest(css) });
          }
          return sheets;
        },
      });
      const { sanitized, surfaceCost } = await runtime.prepare(file, source, viewport);
      check();
      if (!surfaceCost || surfaceCost.imageBytes > 64 * 1024 * 1024 || surfaceCost.nodes > 50_000) throw new Error("Frame exceeds preview budget.");
      const version = digest(JSON.stringify([workspaceId, repository, directory, directoryId, revision, frameId, viewport]) + sanitized);
      if (knownRevision === version) return { revision: version, unchanged: true as const };
      const png = cached?.revision === version ? cached.png : (await this.host.capture(sanitized, viewport, deadline)).toString("base64");
      check();
      if (png.length > DESIGN_LIMITS.pngChars) throw new Error("Preview exceeds transfer budget.");
      this.pictures.put(key, { revision: version, png, design: inputs.dependencies, repository: repo.dependencies },
        inputs.dependencies.metadataBytes + repo.dependencies.metadataBytes);
      return { revision: version, png };
    });
    this.tail = next.then(() => {}, () => {});
    try { return await next; } finally { this.pending--; }
  }

  async dispose() {
    this.stop.abort();
    await this.tail;
    this.pictures.clear();
    await this.host.dispose();
  }
}
