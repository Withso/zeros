// ============================================
// COMPONENT: DesignSystemFilesView
// PURPOSE: The Files section of the Design system view: the design-system
//          folder as it is in the repo, grouped into folders, documents, data
//          and styles, each file saying where the view shows it, with a
//          preview pane, Open in Files and Go to its section.
// USED IN: DesignSystemView
// ============================================

import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Braces,
  ChevronRight,
  FileCode,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Palette,
} from "./design-icons";

import { Button, ListRow, type ListRowProps } from "../../shared/ui/primitives";
import { cn } from "../../shared/ui/cn";
import { readWorkspaceFile } from "../../platform/files";
import { fileReadErrorText } from "../../shared/lib/file-read-error";

export interface DesignSystemFileNode {
  kind: "file";
  name: string;
  /** Repo-relative path. */
  path: string;
}

export interface DesignSystemFolderNode {
  kind: "folder";
  name: string;
  path: string;
  /** Files under it, at any depth. */
  count: number;
  children: (DesignSystemFolderNode | DesignSystemFileNode)[];
}

export interface DesignSystemFileGroups {
  folders: DesignSystemFolderNode[];
  documents: DesignSystemFileNode[];
  data: DesignSystemFileNode[];
  styles: DesignSystemFileNode[];
  other: DesignSystemFileNode[];
}

const DOCUMENT = /\.(md|mdx|txt)$/i;
const DATA = /\.(json|ya?ml|toml)$/i;
const STYLE = /\.(css|scss)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|ico)$/i;
const HTML = /\.html?$/i;

/** The folder's files as the list draws them: folders first (folders, then
 * files, by name), then the top-level files by what they are. */
export function designSystemFileGroups(paths: readonly string[], root: string): DesignSystemFileGroups {
  const top: DesignSystemFolderNode = { kind: "folder", name: "", path: root, count: 0, children: [] };
  for (const path of [...paths].sort()) {
    if (!path.startsWith(`${root}/`)) continue;
    const parts = path.slice(root.length + 1).split("/");
    let folder = top;
    folder.count += 1;
    for (const part of parts.slice(0, -1)) {
      let next = folder.children.find((child): child is DesignSystemFolderNode => child.kind === "folder" && child.name === part);
      if (!next) {
        next = { kind: "folder", name: part, path: `${folder.path}/${part}`, count: 0, children: [] };
        folder.children.push(next);
      }
      next.count += 1;
      folder = next;
    }
    folder.children.push({ kind: "file", name: parts.at(-1)!, path });
  }
  const order = (node: DesignSystemFolderNode) => {
    node.children.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "folder" ? -1 : 1));
    for (const child of node.children) if (child.kind === "folder") order(child);
  };
  order(top);
  const files = top.children.filter((child): child is DesignSystemFileNode => child.kind === "file");
  return {
    folders: top.children.filter((child): child is DesignSystemFolderNode => child.kind === "folder"),
    documents: files.filter((file) => DOCUMENT.test(file.name)),
    data: files.filter((file) => DATA.test(file.name)),
    styles: files.filter((file) => STYLE.test(file.name)),
    other: files.filter((file) => !DOCUMENT.test(file.name) && !DATA.test(file.name) && !STYLE.test(file.name)),
  };
}

/** What a file is, in words. */
export function designSystemFileKind(name: string): string {
  if (DOCUMENT.test(name)) return "Document";
  if (DATA.test(name)) return "Data file";
  if (STYLE.test(name)) return "Stylesheet";
  if (HTML.test(name)) return "HTML page";
  if (IMAGE.test(name)) return "Image";
  return "File";
}

/** Where the view shows a file, by its path inside the folder. */
export function designSystemFileShownIn(relative: string): { label: string; section: string } | null {
  if (relative === "README.md") return { label: "Overview", section: "overview" };
  if (relative === "tokens.json") return { label: "Colors", section: "color" };
  if (relative === "preview.css" || relative.startsWith("components/")) return { label: "Components", section: "components" };
  if (relative.startsWith("assets/")) return { label: "Assets", section: "assets" };
  return null;
}

const iconFor = (name: string) =>
  IMAGE.test(name) ? FileImage : DATA.test(name) ? Braces : STYLE.test(name) ? Palette : HTML.test(name) ? FileCode : FileText;

const PREVIEW_LIMIT = 6000;

/** "719 B", "18 KB", "1.2 MB". */
export function designSystemFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DesignSystemFilesView({
  files,
  root,
  folder,
  revision,
  onOpenFile,
  onGoTo,
}: {
  /** Repo-relative paths under the design-system folder. */
  files: readonly string[];
  /** The design-system folder, repo-relative. */
  root: string;
  folder: string | null;
  revision: unknown;
  onOpenFile?: (path: string) => void;
  onGoTo: (section: string) => void;
}) {
  const groups = useMemo(() => designSystemFileGroups(files, root), [files, root]);
  const [selected, setSelected] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const shown = selected && files.includes(selected) ? selected : (groups.documents[0]?.path ?? files[0] ?? null);
  const toggle = (path: string) => setOpen((current) => {
    const next = new Set(current);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });

  const renderFile = (file: DesignSystemFileNode, depth: number) => {
    const relative = file.path.slice(root.length + 1);
    const where = designSystemFileShownIn(relative);
    const Icon = iconFor(file.name);
    return (
      <FileRow
        key={file.path}
        depth={depth}
        data-design-system-file={file.path}
        aria-current={file.path === shown ? "true" : undefined}
        aria-pressed={file.path === shown}
        onClick={() => setSelected(file.path)}
      >
        <Icon className="text-fg3 size-3.5 shrink-0" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-fg1 truncate">{file.name}</span>
          <span className="text-fg3 truncate text-3xxs">{designSystemFileKind(file.name)}{where ? ` · Shown in ${where.label}` : ""}</span>
        </span>
      </FileRow>
    );
  };
  const renderFolder = (node: DesignSystemFolderNode, depth: number): React.ReactNode => {
    const expanded = open.has(node.path);
    return (
      <React.Fragment key={node.path}>
        <FileRow depth={depth} data-design-system-folder={node.path} aria-expanded={expanded} onClick={() => toggle(node.path)}>
          <ChevronRight className={cn("text-fg3 size-3 shrink-0", expanded && "rotate-90")} aria-hidden />
          {expanded ? <FolderOpen className="text-fg3 size-3.5 shrink-0" aria-hidden /> : <Folder className="text-fg3 size-3.5 shrink-0" aria-hidden />}
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-fg1 truncate">{node.name}</span>
            <span className="text-fg3 text-3xxs">{node.count === 1 ? "1 file" : `${node.count} files`}</span>
          </span>
        </FileRow>
        {expanded ? node.children.map((child) => (child.kind === "folder" ? renderFolder(child, depth + 1) : renderFile(child, depth + 1))) : null}
      </React.Fragment>
    );
  };
  const group = (label: string, nodes: React.ReactNode[]) => nodes.length ? (
    <div role="group" aria-label={label} key={label}>
      <h3 className="text-fg3 m-0 px-3 pt-3 pb-1 text-3xxs font-medium tracking-wide uppercase">{label}</h3>
      {nodes}
    </div>
  ) : null;

  if (!files.length) return <p className="text-fg3 m-0 p-6 text-xs">This folder has no files yet.</p>;
  return (
    <div className="flex min-h-full" data-design-system-files="">
      {/* Room under the last row for the floating Ask agent. */}
      <div className="border-border1 w-96 shrink-0 border-r pb-12">
        {group("Folders", groups.folders.map((node) => renderFolder(node, 0)))}
        {group("Documents", groups.documents.map((file) => renderFile(file, 0)))}
        {group("Data", groups.data.map((file) => renderFile(file, 0)))}
        {group("Styles", groups.styles.map((file) => renderFile(file, 0)))}
        {group("Other", groups.other.map((file) => renderFile(file, 0)))}
      </div>
      {shown ? <DesignSystemFilePreview key={shown} path={shown} root={root} folder={folder} revision={revision} onOpenFile={onOpenFile} onGoTo={onGoTo} /> : null}
    </div>
  );
}

function FileRow({ depth, className, ...props }: ListRowProps & { depth: number }) {
  return (
    <ListRow
      variant="panel"
      className={cn("border-border1 h-auto min-h-10 rounded-none border-b py-1", className)}
      style={{ paddingLeft: `${12 + depth * 16}px` }}
      {...props}
    />
  );
}

function DesignSystemFilePreview({
  path,
  root,
  folder,
  revision,
  onOpenFile,
  onGoTo,
}: {
  path: string;
  root: string;
  folder: string | null;
  revision: unknown;
  onOpenFile?: (path: string) => void;
  onGoTo: (section: string) => void;
}) {
  const name = path.split("/").at(-1) ?? path;
  const relative = path.slice(root.length + 1);
  const where = designSystemFileShownIn(relative);
  const [content, setContent] = useState<{ text: string | null; image: string | null; note: string | null; error: string | null; bytes: number | null } | null>(null);
  useEffect(() => {
    if (!folder) return;
    let current = true;
    readWorkspaceFile(folder, path).then(
      (result) => {
        if (!current) return;
        const bytes = result?.bytes ?? null;
        if (result?.kind === "text" && typeof result.content === "string") setContent({ text: result.content, image: null, note: null, error: null, bytes });
        else if (result?.kind === "image" && result.dataUrl) setContent({ text: null, image: result.dataUrl, note: null, error: null, bytes });
        else if (result?.kind === "binary" || result?.kind === "image" || result?.kind === "video") setContent({ text: null, image: null, note: "No preview for this kind of file.", error: null, bytes });
        else if (result?.kind === "too-large") setContent({ text: null, image: null, note: "Too large to preview.", error: null, bytes });
        else setContent({ text: null, image: null, note: null, error: fileReadErrorText(result?.error) ?? "Couldn’t read this file.", bytes: null });
      },
      (error: unknown) => current && setContent({ text: null, image: null, note: null, error: error instanceof Error ? error.message : String(error), bytes: null }),
    );
    return () => { current = false; };
  }, [folder, path, revision]);

  return (
    <aside aria-label={`${name} preview`} className="flex min-w-0 flex-1 flex-col items-center gap-3 p-4" data-design-system-file-preview={path}>
      <div className="border-border1 bg-bg2 h-64 w-full max-w-md overflow-hidden rounded-lg border">
        {!content ? (
          <div aria-busy="true" aria-label={`Loading ${name}`} className="h-full" />
        ) : content.error ? (
          <p className="text-red-text m-0 p-3 text-xs">{content.error}</p>
        ) : content.image ? (
          <img src={content.image} alt="" className="h-full w-full object-contain p-3" />
        ) : content.note ? (
          <p className="text-fg3 m-0 p-3 text-xs">{content.note}</p>
        ) : (
          <pre className="text-fg2 m-0 h-full overflow-hidden p-3 font-mono text-3xxs whitespace-pre">{(content.text ?? "").slice(0, PREVIEW_LIMIT)}</pre>
        )}
      </div>
      <div className="flex gap-2">
        <Button variant="secondary" disabled={!onOpenFile} onClick={() => onOpenFile?.(path)}><ArrowUpRight aria-hidden />Open in Files</Button>
      </div>
      <div className="flex flex-col items-center gap-1 text-center">
        <span className="text-fg1 text-sm font-medium">{name}</span>
        <span className="text-fg3 text-xs">{designSystemFileKind(name)}{where ? ` · Shown in ${where.label}` : ""}</span>
        {content?.bytes != null ? (
          <span className="text-fg3 text-xs" data-design-system-file-size="">{designSystemFileSize(content.bytes)} · {(name.split(".").at(-1) ?? "").toUpperCase()}</span>
        ) : null}
        <span className="text-fg3 font-mono text-3xxs">{relative ? `design-system/${relative}` : path}</span>
      </div>
      {where ? (
        <Button variant="ghost" onClick={() => onGoTo(where.section)} data-design-system-go-to={where.section}>
          <ArrowRight aria-hidden />Go to {where.label}
        </Button>
      ) : null}
    </aside>
  );
}
