import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CodeView, type CodeViewItem } from "@pierre/diffs/react";
import { FileX2, FolderOpen } from "lucide-react";

import { revealInFinder } from "../../platform/app";
import { drive, type DriveFile, type DrivePreview } from "../../platform/drive";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { Button, IconButton, Tooltip } from "../../shared/ui/primitives";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { SideDrawer, SideDrawerHeader } from "../../shared/ui/primitives/side-drawer";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { useCodeFontRevision } from "../../shared/theme/code-font";
import { zerosCodeViewOptions } from "../../shared/theme/diff-theme";
import { useCodeTheme } from "../../shared/theme/use-code-theme";
import { useChats, useWorkspaceDispatch } from "../../state/store";
import { FileMediaPreview } from "../../shell/workbench/tabs/file-media-preview";
import { MarkdownPreview } from "../../shell/workbench/tabs/markdown-preview";
import { ReviewTextLink } from "../../shell/workbench/tabs/review-shared-components";
import { useDriveListing, useDrivePreview } from "./drive-data";
import { driveFileFolder, driveFileName, driveSize } from "./drive-model";
import type { DriveFileRef } from "./drive-open";
import { DriveWriterLabel } from "./drive-row";

/** One Drive file over the project page. */
export function DriveFilePage({ repoRoot, file, active, onClose }: {
  repoRoot: string;
  file: DriveFileRef | null;
  active: boolean;
  onClose: () => void;
}) {
  // The drawer asks once the file is gone.
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (file) last.current = file.fileId;
  }, [file]);
  return (
    <SideDrawer
      open={!!file}
      mode="full"
      active={active}
      onClose={onClose}
      returnFocusTo={() => document.querySelector<HTMLElement>(`[data-drive-file="${CSS.escape(last.current ?? "")}"] [role="button"]`)}
    >
      {file ? <DriveFileContent key={file.fileId} repoRoot={repoRoot} opened={file} active={active} /> : null}
    </SideDrawer>
  );
}

function DriveFileContent({ repoRoot, opened, active }: { repoRoot: string; opened: DriveFileRef; active: boolean }) {
  const listing = useDriveListing(repoRoot, active).data;
  const ready = listing?.available ? listing : null;
  const listed: DriveFile | undefined = ready?.files.find((entry) => entry.fileId === opened.fileId);
  const file: DriveFileRef = listed ?? opened;
  const preview = useDrivePreview(file.versionId);
  const chats = useChats();
  const chat = chats.find((entry) => entry.id === listed?.chatId);
  const dispatch = useWorkspaceDispatch();
  const [mediaActions, setMediaActions] = useState<HTMLElement | null>(null);
  const folder = driveFileFolder(file.path);
  return (
    <>
      <SideDrawerHeader
        title={driveFileName(file.path)}
        status={folder ? <span className="text-fg3 truncate text-xs">{folder}</span> : undefined}
        actions={ready ? (
          <Tooltip label="Show in Finder">
            <IconButton label="Show in Finder" onClick={() => void revealInFinder(`${ready.info.finder}/${file.path}`)}>
              <FolderOpen />
            </IconButton>
          </Tooltip>
        ) : null}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="text-fg2 border-border1 flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-4 text-xs">
            {listed ? <DriveWriterLabel who={listed.who} /> : null}
            {chat ? (
              <ReviewTextLink
                onClick={() => dispatch({ type: "OPEN_WORKSPACE", folder: chat.folder ?? repoRoot, repoRoot, chatId: chat.id })}
              >
                {chat.title}
              </ReviewTextLink>
            ) : null}
            {listed ? (
              <span className="text-fg3 min-w-0 truncate tabular-nums">
                {new Date(listed.when).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                {" · "}{driveSize(listed.bytes)}
              </span>
            ) : null}
            <span className="ml-auto flex shrink-0 items-center gap-2">
              <span ref={setMediaActions} className="contents" />
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {preview.data ? (
              <DrivePreviewBody key={file.versionId} preview={preview.data} active={active} actions={mediaActions} />
            ) : preview.error ? (
              <MessageRow tone="error" actions={<Button variant="ghost" size="compact" onClick={preview.refresh}>Retry</Button>}>
                Couldn’t open this file.
              </MessageRow>
            ) : <PreviewSkeleton />}
          </div>
        </div>
      </div>
    </>
  );
}

function DrivePreviewBody({ preview, active, actions }: {
  preview: DrivePreview;
  active: boolean;
  actions: HTMLElement | null;
}) {
  if (preview.kind === "text")
    return /\.(md|mdx|markdown)$/i.test(preview.path) ? (
      <div className="px-6 py-5">
        <MarkdownPreview markdown={preview.content ?? ""} path={preview.path} />
      </div>
    ) : <DriveSourceView path={preview.path} content={preview.content ?? ""} revision={preview.versionId} />;
  if (preview.kind === "image" || preview.kind === "video")
    return <DriveMedia preview={preview} kind={preview.kind} active={active} actions={actions} />;
  return (
    <EmptyState icon={FileX2}>
      {preview.kind === "too-large" ? "This file is too large to show here." : "This file can’t be shown here."}
    </EmptyState>
  );
}

function DriveSourceView({ path, content, revision }: { path: string; content: string; revision: string }) {
  const codeThemeId = useCodeTheme();
  const fontRevision = useCodeFontRevision();
  const items = useMemo<CodeViewItem<undefined>[]>(() => [
    { id: path, type: "file", file: { name: path, contents: content, cacheKey: revision } },
  ], [path, content, revision]);
  const options = useMemo(
    () => zerosCodeViewOptions({ codeThemeId, fontRevision, disableFileHeader: true, surface: "bg1" }),
    [codeThemeId, fontRevision],
  );
  return <CodeView items={items} options={options} className="relative h-full min-h-0 overflow-x-hidden overflow-y-auto" />;
}

function DriveMedia({ preview, kind, active, actions }: {
  preview: DrivePreview;
  kind: "image" | "video";
  active: boolean;
  actions: HTMLElement | null;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const open = useCallback(() => drive.openMedia(preview), [preview]);
  useEffect(() => {
    let release: (() => void) | undefined;
    let closed = false;
    void open().then((lease) => {
      if (closed) lease.release();
      else {
        release = lease.release;
        setUrl(lease.url);
      }
    }, () => setFailed(true));
    return () => {
      closed = true;
      release?.();
    };
  }, [open]);
  if (failed) return <EmptyState icon={FileX2}>This file can’t be shown here.</EmptyState>;
  return url ? (
    <FileMediaPreview
      kind={kind}
      source={url}
      sourceIdentity={preview.versionId}
      path={preview.path}
      active={active}
      actionsContainer={actions}
    />
  ) : null;
}

function PreviewSkeleton() {
  return (
    <div aria-busy="true" aria-label="File" className="flex flex-col gap-3 px-6 py-6">
      {["w-40", "w-80", "w-72", "w-64"].map((width) => <SkeletonLine key={width} className={width} />)}
    </div>
  );
}
