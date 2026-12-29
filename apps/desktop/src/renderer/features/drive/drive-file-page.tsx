import { useCallback, useEffect, useMemo, useRef, useState, type Ref } from "react";
import { CodeView, type CodeViewItem } from "@pierre/diffs/react";
import { FileX2, FolderOpen, RotateCcw, X } from "lucide-react";

import { revealInFinder } from "../../platform/app";
import { drive, type DriveFile, type DrivePreview, type DriveVersion } from "../../platform/drive";
import { cn } from "../../shared/ui/cn";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { Button, IconButton, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { SegmentedControl } from "../../shared/ui/primitives/segmented-control";
import { SideDrawer, SideDrawerHeader } from "../../shared/ui/primitives/side-drawer";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { useCodeFontRevision } from "../../shared/theme/code-font";
import { zerosCodeViewOptions } from "../../shared/theme/diff-theme";
import { useCodeTheme } from "../../shared/theme/use-code-theme";
import { useChats, useWorkspaceDispatch } from "../../state/store";
import { FileMediaPreview } from "../../shell/workbench/tabs/file-media-preview";
import { MarkdownPreview } from "../../shell/workbench/tabs/markdown-preview";
import { ReviewTextLink } from "../../shell/workbench/tabs/review-shared-components";
import { formatCompactAge } from "../agent/format-age";
import { DiffHoverPreview } from "../agent/renderers/diff-hover-preview";
import { buildUnifiedDiffPatch } from "../agent/renderers/tool-edit";
import {
  loadOlderDriveVersions,
  refreshDrive,
  useDriveHistory,
  useDriveListing,
  useDrivePreview,
} from "./drive-data";
import { driveFileFolder, driveFileName, driveSize, writerName } from "./drive-model";
import type { DriveFileRef } from "./drive-open";
import { DriveWriterLabel } from "./drive-row";

/** One Drive file over the project page, with its older versions beside it. */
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
  const history = useDriveHistory(file);
  const versions = history.data?.versions ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const [view, setView] = useState<"file" | "changes">("file");
  const index = Math.max(0, versions.findIndex((version) => version.versionId === picked));
  const version = versions[index] as DriveVersion | undefined;
  const before = versions[index + 1] as DriveVersion | undefined;
  const versionId = version?.versionId ?? file.versionId;
  const older = index > 0;
  const preview = useDrivePreview(versionId);
  const previous = useDrivePreview(view === "changes" && before ? before.versionId : null);
  const chats = useChats();
  const shown = version ?? listed;
  const chat = chats.find((entry) => entry.id === shown?.chatId);
  const dispatch = useWorkspaceDispatch();
  const comparable = preview.data?.kind === "text" && !!before;
  const comparing = view === "changes" && comparable;
  const [restoring, setRestoring] = useState(false);
  const versionList = useRef<HTMLElement>(null);
  const [mediaActions, setMediaActions] = useState<HTMLElement | null>(null);
  const restore = async (target: string) => {
    if (restoring) return;
    setRestoring(true);
    const answer = await drive.restore({ versionId: target });
    setRestoring(false);
    if (!answer.available) {
      toast.error("Couldn’t restore this version.");
      return;
    }
    setPicked(null);
    refreshDrive(repoRoot);
    // The pressed Restore is gone; without a new place, Escape would no longer close the file.
    versionList.current?.querySelector("button")?.focus({ preventScroll: true });
  };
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
            {shown ? <DriveWriterLabel who={shown.who} /> : null}
            {chat ? (
              <ReviewTextLink
                onClick={() => dispatch({ type: "OPEN_WORKSPACE", folder: chat.folder ?? repoRoot, repoRoot, chatId: chat.id })}
              >
                {chat.title}
              </ReviewTextLink>
            ) : null}
            {shown ? (
              <span className="text-fg3 min-w-0 truncate tabular-nums">
                {new Date(shown.when).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                {" · "}{driveSize(shown.bytes)}
              </span>
            ) : null}
            <span className="ml-auto flex shrink-0 items-center gap-2">
              <span ref={setMediaActions} className="contents" />
              {comparable ? (
                <SegmentedControl
                  aria-label="Show"
                  value={view}
                  onValueChange={setView}
                  options={[{ value: "file", label: "File" }, { value: "changes", label: "Changes" }]}
                />
              ) : null}
              {older ? (
                <Button size="compact" disabled={restoring} onClick={() => void restore(versionId)}>Restore</Button>
              ) : null}
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {preview.data ? (
              comparing ? (
                previous.data ? (
                  <DiffHoverPreview
                    embedded
                    path={file.path}
                    patch={buildUnifiedDiffPatch(file.path, previous.data.content ?? "", preview.data.content ?? "")}
                  />
                ) : <PreviewSkeleton />
              ) : <DrivePreviewBody key={versionId} preview={preview.data} active={active} actions={mediaActions} />
            ) : preview.error ? (
              <MessageRow tone="error" actions={<Button variant="ghost" size="compact" onClick={preview.refresh}>Retry</Button>}>
                Couldn’t open this version.
              </MessageRow>
            ) : <PreviewSkeleton />}
          </div>
        </div>
        <DriveHistory
          listRef={versionList}
          fileId={file.fileId}
          versions={versions}
          more={history.data?.before != null}
          failed={!history.data && !!history.error}
          onRetry={history.refresh}
          shown={versionId}
          titles={useMemo(() => new Map(chats.map((entry) => [entry.id, entry.title])), [chats])}
          onPick={setPicked}
          onRestore={(target) => void restore(target)}
        />
      </div>
    </>
  );
}

export function DriveHistory({ listRef, fileId, versions, more, failed, onRetry, shown, titles, onPick, onRestore, onClose }: {
  onClose?: () => void;
  fileId: string;
  versions: DriveVersion[];
  more: boolean;
  failed: boolean;
  onRetry: () => void;
  shown: string;
  titles: ReadonlyMap<string, string>;
  onPick: (versionId: string) => void;
  onRestore: (versionId: string) => void;
  listRef: Ref<HTMLElement>;
}) {
  const contributors = versions[0]?.contributors ?? [];
  return (
    <aside ref={listRef} className="border-border1 flex w-72 shrink-0 flex-col overflow-y-auto border-l" aria-label="History">
      {contributors.length > 1 ? (
        <section className="flex flex-col px-1.5 pt-1.5">
          <h3 className="text-fg3 text-3xxs m-0 flex h-7 items-center px-2 font-medium">Added by</h3>
          {contributors.map((entry) => (
            <div key={`${entry.who}:${entry.chatId}`} className="text-fg2 flex h-7 items-center gap-2 px-2 text-xs">
              <DriveWriterLabel who={entry.who} className="shrink-0" />
              <span className="text-fg3 min-w-0 truncate">{entry.chatId ? titles.get(entry.chatId) : null}</span>
              <span className="text-fg3 ml-auto shrink-0 tabular-nums">{driveSize(entry.bytes)}</span>
            </div>
          ))}
        </section>
      ) : null}
      <section className="flex flex-col px-1.5 py-1.5">
        <div className="flex h-7 items-center justify-between pl-2">
          <h3 className="text-fg3 text-3xxs m-0 font-medium">Versions</h3>
          {onClose ? <IconButton size="compact" label="Close history" onClick={onClose}><X /></IconButton> : null}
        </div>
        {failed ? (
          <MessageRow tone="error" actions={<Button variant="ghost" size="compact" onClick={onRetry}>Retry</Button>}>
            Couldn’t load versions.
          </MessageRow>
        ) : null}
        {versions.map((version, index) => {
          const chosen = version.versionId === shown;
          return (
            <div key={version.versionId} className="group/version relative">
              <Button
                variant="ghost"
                aria-current={chosen || undefined}
                onClick={() => onPick(version.versionId)}
                className={cn("h-8 w-full justify-start gap-2 px-2 font-normal", chosen && "bg-selected-bg")}
              >
                <DriveWriterLabel who={version.who} className="shrink-0" />
                <span className="text-fg3 min-w-0 truncate">{versionNote(version, titles)}</span>
                <span className="text-fg3 ml-auto shrink-0 tabular-nums">
                  {index === 0 ? "Now" : formatCompactAge(version.when)}
                </span>
              </Button>
              {index > 0 && version.kind !== "deleted" ? (
                <span className={cn("pointer-events-none absolute inset-y-0 right-1 flex items-center rounded-md pl-1 opacity-0 group-hover/version:opacity-100 focus-within:opacity-100", chosen ? "bg-selected-bg" : "bg-bg1-hover")}>
                  <Tooltip label="Restore">
                    <IconButton
                      size="compact"
                      className="pointer-events-auto"
                      label={`Restore the version by ${writerName(version.who)}`}
                      onClick={() => onRestore(version.versionId)}
                    >
                      <RotateCcw />
                    </IconButton>
                  </Tooltip>
                </span>
              ) : null}
            </div>
          );
        })}
        {more ? (
          <Button
            variant="ghost"
            className="text-fg2 justify-start px-2 font-normal"
            onClick={() => void loadOlderDriveVersions(fileId).catch(() => toast.error("Couldn’t load older versions."))}
          >
            Show more
          </Button>
        ) : null}
      </section>
    </aside>
  );
}

function versionNote(version: DriveVersion, titles: ReadonlyMap<string, string>): string {
  if (version.kind === "restored") return "Restored";
  if (version.kind === "deleted") return "Deleted";
  if (version.kind === "merged") return "Combined";
  return (version.chatId && titles.get(version.chatId)) || (version.number === 1 ? "Created" : "");
}

export function DrivePreviewBody({ preview, active, actions }: {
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

export function PreviewSkeleton() {
  return (
    <div aria-busy="true" aria-label="File" className="flex flex-col gap-3 px-6 py-6">
      {["w-40", "w-80", "w-72", "w-64"].map((width) => <SkeletonLine key={width} className={width} />)}
    </div>
  );
}
