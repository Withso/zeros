// ============================================
// COMPONENT: DesignSystemAssetsView
// PURPOSE: The Assets section of the Design system view (frame DS-08, A):
//          every file in design-system/assets/ as a tile on a quiet
//          checkerboard, and the picked one large in a pane with its path,
//          Open in Files and Copy path.
// USED IN: DesignSystemView
// ============================================

import React, { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Copy, FileImage, Image as ImageIcon, Plus, Sparkles } from "./design-icons";

import { Button, Tile, toast } from "../../shared/ui/primitives";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { cn } from "../../shared/ui/cn";
import { readWorkspaceFile, readWorkspaceImageThumbnail, type ReadFileResult, type ReadImageThumbnailResult } from "../../platform/files";
import { fileReadErrorText } from "../../shared/lib/file-read-error";
import { designSystemFileSize } from "./design-system-files-view";

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i;
const FONT = /\.(woff2?|ttf|otf)$/i;

/** The folder's assets, in name order. */
export function designSystemAssetPaths(files: readonly string[], root: string): string[] {
  return files.filter((path) => path.startsWith(`${root}/assets/`) && !path.split("/").at(-1)!.startsWith(".")).sort((a, b) => a.localeCompare(b));
}

/** "SVG", "PNG", "Font". */
export function designSystemAssetKind(name: string): string {
  if (FONT.test(name)) return "Font";
  const extension = name.includes(".") ? name.split(".").at(-1)! : "";
  return extension ? extension.toUpperCase() : "File";
}

export interface AssetRead {
  /** A picture the tile and the pane can draw, or null. */
  src: string | null;
  bytes: number | null;
  error: string | null;
  /** The source's pixel size when the read says it (an SVG's own, or a
   * thumbnail's source); null when unknown; absent when the img can measure it. */
  size?: string | null;
}

/** "64 × 64" from the root svg's width and height, else its viewBox; an img
 * would report the 150 × 150 default for a viewBox-only SVG. */
export function designSystemSvgSize(source: string): string | null {
  // indexOf, not a regex: a file of repeated "<svg " would make one backtrack.
  const start = source.search(/<svg[\s>/]/i);
  const end = start < 0 ? -1 : source.indexOf(">", start);
  if (end < 0) return null;
  const root = source.slice(start, end + 1);
  const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(root)?.[1];
  const length = (value: string | undefined) => (value && /^\s*\d+(\.\d+)?(px)?\s*$/.test(value) ? Math.round(Number.parseFloat(value)) : null);
  const width = length(attribute("width"));
  const height = length(attribute("height"));
  if (width && height) return `${width} × ${height}`;
  const box = attribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  return box?.length === 4 && box[2]! > 0 && box[3]! > 0 ? `${Math.round(box[2]!)} × ${Math.round(box[3]!)}` : null;
}

/** An SVG's text from a data URL the engine sent, or null. */
function svgText(dataUrl: string): string | null {
  const match = /^data:image\/svg\+xml(;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(dataUrl);
  if (!match) return null;
  try {
    if (!match[2]) return decodeURIComponent(match[3]!);
    const binary = atob(match[3]!);
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function designSystemAssetRead(path: string, result: ReadFileResult | ReadImageThumbnailResult | null): AssetRead {
  const svg = /\.svg$/i.test(path);
  if (!result) return { src: null, bytes: null, error: "Couldn’t read this file." };
  if (result.kind === "error") return { src: null, bytes: null, error: fileReadErrorText(result.error) || "Couldn’t read this file." };
  const bytes = result.bytes ?? null;
  if (result.kind === "image" && result.dataUrl) {
    const thumbnail = result as ReadImageThumbnailResult;
    const size = svg
      ? designSystemSvgSize(svgText(result.dataUrl) ?? "")
      : thumbnail.sourceWidth && thumbnail.sourceHeight ? `${thumbnail.sourceWidth} × ${thumbnail.sourceHeight}`
      // A whole file: the img measures it once it loads.
      : thumbnail.fullResolution === false ? null : undefined;
    return { src: result.dataUrl, bytes, error: null, size };
  }
  // An engine that sends an SVG as text: drawn from that text, in an img.
  if (result.kind === "text" && svg && "content" in result && typeof result.content === "string")
    return { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(result.content)}`, bytes, error: null, size: designSystemSvgSize(result.content) };
  return { src: null, bytes, error: null };
}

/** A failed re-read keeps the read it last confirmed; only a first read shows the error. */
export function designSystemAssetSettle(last: AssetRead | null, next: AssetRead): AssetRead {
  return next.error !== null && last !== null && last.error === null ? last : next;
}

/** Reads one asset once it is wanted: a tile takes the bounded thumbnail (the
 * whole file where there is none), the pane the whole file. A re-read keeps
 * the last picture until the new one lands. Pictures draw in an img, where an
 * SVG's scripts never run. */
function useDesignSystemAsset(folder: string | null, path: string, revision: unknown, wanted: boolean, whole: boolean): AssetRead | null {
  const [read, setRead] = useState<AssetRead | null>(null);
  useEffect(() => {
    if (!folder || !wanted) return;
    let current = true;
    // A font or other file has no picture; the read only gives its size.
    const load = whole || !IMAGE.test(path)
      ? readWorkspaceFile(folder, path)
      : readWorkspaceImageThumbnail(folder, path, 256).then((thumbnail) => thumbnail ?? readWorkspaceFile(folder, path));
    load.then(
      (result) => {
        if (!current) return;
        const next = designSystemAssetRead(path, result);
        setRead((last) => designSystemAssetSettle(last, next));
      },
      (error: unknown) => {
        if (!current) return;
        const next = { src: null, bytes: null, error: (error instanceof Error ? error.message : String(error)) || "Couldn’t read this file." };
        setRead((last) => designSystemAssetSettle(last, next));
      },
    );
    return () => { current = false; };
  }, [folder, path, revision, wanted, whole]);
  return read;
}

/** True once the element has come near the screen; it stays true. */
export function useSeen(ref: React.RefObject<Element | null>): boolean {
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = ref.current;
    if (seen || !element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    }, { rootMargin: "400px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, seen]);
  return seen;
}

/** A quiet checkerboard (design-workspace-ui.css), so a transparent logo still reads. */
const CHECKER = "zd-design-asset-art";

function AssetPicture({ name, read, large, onSize }: { name: string; read: AssetRead | null; large?: boolean; onSize?: (size: string) => void }) {
  // A font's specimen is content, not chrome, so it sits outside the type scale.
  if (FONT.test(name)) return <span aria-hidden className="text-fg1 leading-none font-semibold" style={{ fontSize: large ? 56 : 36 }}>Aa</span>;
  if (read?.src)
    return (
      <img
        src={read.src}
        alt=""
        className={cn("max-h-full max-w-full object-contain", large ? "p-6" : "p-4")}
        onLoad={(event) => {
          // A thumbnail is smaller than its source, and an img sizes a viewBox-only SVG 150 × 150.
          if (read.size !== undefined || /\.svg$/i.test(name)) return;
          const image = event.currentTarget;
          if (image.naturalWidth && image.naturalHeight) onSize?.(`${image.naturalWidth} × ${image.naturalHeight}`);
        }}
      />
    );
  if (!read) return <span aria-busy="true" aria-label={`Loading ${name}`} className="size-full" />;
  return <FileImage aria-hidden className="text-fg3 size-8" strokeWidth={1.25} />;
}

function assetMeta(name: string, read: AssetRead | null, size: string | null): string {
  return [designSystemAssetKind(name), read?.bytes != null ? designSystemFileSize(read.bytes) : null, read?.size ?? size].filter(Boolean).join(" · ");
}

function DesignSystemAssetTile({
  path,
  folder,
  revision,
  selected,
  onSelect,
}: {
  path: string;
  folder: string | null;
  revision: unknown;
  selected: boolean;
  onSelect: () => void;
}) {
  const name = path.split("/").at(-1) ?? path;
  const tileRef = useRef<HTMLButtonElement>(null);
  const seen = useSeen(tileRef);
  const read = useDesignSystemAsset(folder, path, revision, seen, false);
  const [size, setSize] = useState<string | null>(null);
  const meta = read?.error ?? assetMeta(name, read, size);
  return (
    <Tile
      ref={tileRef}
      aria-pressed={selected}
      aria-label={name}
      data-design-system-asset={path}
      onClick={onSelect}
      // Selection is a fill, like every list in the app.
      className={cn("flex min-w-0 flex-col overflow-hidden rounded-lg p-0", selected && "bg-selected-bg hover:bg-selected-bg")}
    >
      <span className={cn("border-border1 flex h-30 items-center justify-center overflow-hidden border-b", CHECKER)}>
        <AssetPicture name={name} read={read} onSize={setSize} />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5 px-2.5 py-2">
        <span className="text-fg1 truncate text-xs font-medium">{name}</span>
        <span className={cn("truncate text-3xxs", read?.error ? "text-red-text" : "text-fg3")} data-design-system-asset-meta="">{meta}</span>
      </span>
    </Tile>
  );
}

function DesignSystemAssetPane({
  path,
  root,
  folder,
  revision,
  onOpenFile,
}: {
  path: string;
  root: string;
  folder: string | null;
  revision: unknown;
  onOpenFile?: (path: string) => void;
}) {
  const name = path.split("/").at(-1) ?? path;
  const read = useDesignSystemAsset(folder, path, revision, true, true);
  const [size, setSize] = useState<string | null>(null);
  const shownPath = `design-system/${path.slice(root.length + 1)}`;
  return (
    <aside aria-label={`${name} preview`} className="border-border1 flex w-60 shrink-0 flex-col items-center gap-2 overflow-y-auto border-l px-3 pt-4 pb-12 text-center" data-design-system-asset-preview={path}>
      <div className={cn("border-border1 flex h-44 w-full items-center justify-center overflow-hidden rounded-lg border", CHECKER)}>
        <AssetPicture name={name} read={read} large onSize={setSize} />
      </div>
      <span className="text-fg1 mt-1 text-sm font-medium break-all">{name}</span>
      <span className={cn("text-xs", read?.error ? "text-red-text" : "text-fg3")}>{read?.error ?? assetMeta(name, read, size)}</span>
      <span className="text-fg3 font-mono text-3xxs break-all">{shownPath}</span>
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        <Button variant="secondary" disabled={!onOpenFile} onClick={() => onOpenFile?.(path)}><ArrowUpRight aria-hidden />Open in Files</Button>
        <Button
          variant="secondary"
          onClick={() => {
            void navigator.clipboard.writeText(shownPath).then(
              () => toast.success("Copied path"),
              () => toast.error("Couldn’t copy the path"),
            );
          }}
        >
          <Copy aria-hidden />Copy path
        </Button>
      </div>
    </aside>
  );
}

export function DesignSystemAssetsView({
  assets,
  picked,
  onPick,
  root,
  folder,
  revision,
  editable,
  onOpenFile,
  onAdd,
}: {
  /** null while the folder listing is still loading. */
  assets: readonly string[] | null;
  /** The open asset; the view's Escape closes it before leaving. */
  picked: string | null;
  onPick: (path: string | null) => void;
  root: string;
  folder: string | null;
  revision: unknown;
  editable: boolean;
  onOpenFile?: (path: string) => void;
  onAdd: () => void;
}) {
  const open = picked && assets?.includes(picked) ? picked : null;
  const header = (
    <header className="flex h-10 items-center gap-2 px-1">
      <h2 className="text-fg1 m-0 text-base font-medium" data-design-system-title="">Assets</h2>
      {assets ? <span className="text-fg3 text-xs tabular-nums" data-design-system-count="">{assets.length}</span> : null}
      <span className="flex-1" />
      <Button variant="secondary" disabled={!editable} onClick={onAdd}><Plus aria-hidden />Add</Button>
    </header>
  );
  if (!assets)
    return (
      <section aria-label="Assets" aria-busy="true" className="flex h-full max-w-5xl flex-col p-4" data-design-system-assets="">
        {header}
        <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-3 px-1">
          {[0, 1, 2].map((n) => (
            <span key={n} className="border-border1 flex flex-col overflow-hidden rounded-lg border">
              <span className="border-border1 h-30 border-b" />
              <span className="flex flex-col gap-1.5 px-2.5 py-2.5"><SkeletonLine className="w-20" /><SkeletonLine className="w-28" /></span>
            </span>
          ))}
        </div>
      </section>
    );
  if (!assets.length)
    return (
      <section aria-label="Assets" className="flex h-full max-w-5xl flex-col p-4" data-design-system-assets="">
        {header}
        <EmptyState
          icon={ImageIcon}
          title="No assets yet"
          className="flex-1 pb-12"
          action={<Button variant="secondary" disabled={!editable} onClick={onAdd}><Sparkles aria-hidden />Ask agent to add the logo and icons</Button>}
        >
          Logos, icons, images and fonts in <code className="text-fg2 font-mono text-3xxs">design-system/assets/</code> show here.
        </EmptyState>
      </section>
    );
  return (
    <section aria-label="Assets" className="flex h-full min-h-0" data-design-system-assets="">
      <div className="min-w-0 flex-1 overflow-y-auto p-4 pb-12">
        <div className="max-w-5xl">
        {header}
        <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-3 px-1">
          {assets.map((path) => (
            <DesignSystemAssetTile
              key={path}
              path={path}
              folder={folder}
              revision={revision}
              selected={open === path}
              onSelect={() => onPick(open === path ? null : path)}
            />
          ))}
        </div>
        </div>
      </div>
      {open ? (
        <DesignSystemAssetPane key={open} path={open} root={root} folder={folder} revision={revision} onOpenFile={onOpenFile} />
      ) : null}
    </section>
  );
}
