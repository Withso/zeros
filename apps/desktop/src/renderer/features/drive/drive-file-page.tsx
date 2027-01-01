import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type Ref } from "react";
import { CodeView, type CodeViewItem } from "@pierre/diffs/react";
import { Download, FileX2, CircleUser, RotateCcw, X } from "lucide-react";

import { AgentIcon } from "../agent/agent-icon";
import { drive, type DriveFile, type DrivePreview, type DriveVersion } from "../../platform/drive";
import { cn } from "../../shared/ui/cn";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { Button, IconButton, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { SegmentedControl } from "../../shared/ui/primitives/segmented-control";

import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { useCodeFontRevision } from "../../shared/theme/code-font";
import { zerosCodeViewOptions } from "../../shared/theme/diff-theme";
import { useCodeTheme } from "../../shared/theme/use-code-theme";
import { useChats } from "../../state/store";
import { useVisibleClockValue } from "../../state/use-visible-clock";
import { FileMediaPreview } from "../../shell/workbench/tabs/file-media-preview";
import { MarkdownPreview } from "../../shell/workbench/tabs/markdown-preview";

import { formatCompactAge } from "../agent/format-age";
import { DiffHoverPreview } from "../agent/renderers/diff-hover-preview";
import { buildUnifiedDiffPatch } from "../agent/renderers/tool-edit";
import { loadOlderDriveVersions, refreshDrive, useDriveHistory, useDrivePreview } from "./drive-data";
import { driveFileName, driveSize } from "./drive-model";
import {
  HereHeading,
  RetryRow,
  ItemMenu,
  PathHeader,
  download,
  itemActions,
  type Actions,
  type Item,
} from "./drive-list";
import { useDriveEditor } from "./drive-editor";
import { FileArriving, useWriters, type Writer } from "./drive-cloud-state";
export function DriveHistory({
  listRef,
  fileId,
  versions,
  more,
  failed,
  onRetry,
  shown,
  titles,
  onPick,
  onRestore,
  onClose,
}: {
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
  const writers = useWriters();
  return (
    <aside
      ref={listRef}
      className="border-border1 flex w-72 shrink-0 flex-col overflow-y-auto border-l"
      aria-label="History"
    >
      {contributors.length > 1 ? (
        <section className="flex flex-col px-1.5 pt-1.5">
          <h3 className="text-fg3 text-3xxs m-0 flex h-7 items-center px-2 font-medium">Added by</h3>
          {contributors.map((entry) => (
            <AgentOf key={`${entry.who}:${entry.person}:${entry.chatId}`} label={writers.agentOf(entry)}>
              <div className="text-fg2 flex h-7 items-center gap-2 px-2 text-xs">
                <DriveWriterLabel writer={entry} className="max-w-36 shrink-0" />
                <span className="text-fg3 min-w-0 truncate">{entry.chatId ? titles.get(entry.chatId) : null}</span>
                <span className="text-fg3 ml-auto shrink-0 tabular-nums">{driveSize(entry.bytes)}</span>
              </div>
            </AgentOf>
          ))}
        </section>
      ) : null}
      <section className="flex flex-col px-1.5 py-1.5">
        <div className="flex h-7 items-center justify-between pl-2">
          <h3 className="text-fg3 text-3xxs m-0 font-medium">Versions</h3>
          {onClose ? (
            <IconButton size="compact" label="Close history" onClick={onClose}>
              <X />
            </IconButton>
          ) : null}
        </div>
        {failed ? <RetryRow retry={onRetry}>Couldn’t load versions.</RetryRow> : null}
        {versions.map((version, index) => {
          const chosen = version.versionId === shown;
          return (
            <Fragment key={version.versionId}>
              {version.here && !versions[index - 1]?.here ? <HereHeading /> : null}
              <div className="group/version relative">
                <AgentOf label={writers.agentOf(version)}>
                  <Button
                    variant="ghost"
                    aria-current={chosen || undefined}
                    onClick={() => onPick(version.versionId)}
                    className={cn("h-8 w-full justify-start gap-2 px-2 font-normal", chosen && "bg-selected-bg")}
                  >
                    <DriveWriterLabel writer={version} className="max-w-36 shrink-0" />
                    <span className="text-fg3 min-w-0 truncate">{versionNote(version, titles)}</span>
                    <span className="text-fg3 ml-auto shrink-0 tabular-nums">
                      {index === 0 ? "Now" : formatCompactAge(version.when)}
                    </span>
                  </Button>
                </AgentOf>
                {index > 0 && version.kind !== "deleted" ? (
                  <span
                    className={cn(
                      "pointer-events-none absolute inset-y-0 right-1 flex items-center rounded-md pl-1 opacity-0 group-hover/version:opacity-100 focus-within:opacity-100",
                      chosen ? "bg-selected-bg" : "bg-bg1-hover",
                    )}
                  >
                    <Tooltip label={version.here ? "Download" : "Restore"}>
                      <IconButton
                        size="compact"
                        className="pointer-events-auto"
                        label={`${version.here ? "Download" : "Restore"} the version by ${writers.name(version)}`}
                        onClick={() =>
                          version.here
                            ? void download(drive.export({ versionId: version.versionId }))
                            : onRestore(version.versionId)
                        }
                      >
                        {version.here ? <Download /> : <RotateCcw />}
                      </IconButton>
                    </Tooltip>
                  </span>
                ) : null}
              </div>
            </Fragment>
          );
        })}
        {more ? (
          <Button
            variant="ghost"
            className="text-fg2 justify-start px-2 font-normal"
            onClick={() =>
              void loadOlderDriveVersions(fileId).catch(() => toast.error("Couldn’t load older versions."))
            }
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

export function DrivePreviewBody({
  preview,
  active,
  actions,
}: {
  preview: DrivePreview;
  active: boolean;
  actions: HTMLElement | null;
}) {
  if (preview.kind === "text")
    return /\.(md|mdx|markdown)$/i.test(preview.path) ? (
      <div className="px-6 py-5">
        <MarkdownPreview markdown={preview.content ?? ""} path={preview.path} />
      </div>
    ) : (
      <DriveSourceView path={preview.path} content={preview.content ?? ""} revision={preview.versionId} />
    );
  if (preview.kind === "away") return <FileArriving preview={preview} />;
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
  const items = useMemo<CodeViewItem<undefined>[]>(
    () => [{ id: path, type: "file", file: { name: path, contents: content, cacheKey: revision } }],
    [path, content, revision],
  );
  const options = useMemo(
    () => zerosCodeViewOptions({ codeThemeId, fontRevision, disableFileHeader: true, surface: "bg1" }),
    [codeThemeId, fontRevision],
  );
  return (
    <CodeView items={items} options={options} className="relative h-full min-h-0 overflow-x-hidden overflow-y-auto" />
  );
}

function DriveMedia({
  preview,
  kind,
  active,
  actions,
}: {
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
    void open().then(
      (lease) => {
        if (closed) lease.release();
        else {
          release = lease.release;
          setUrl(lease.url);
        }
      },
      () => setFailed(true),
    );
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
      {["w-40", "w-80", "w-72", "w-64"].map((width) => (
        <SkeletonLine key={width} className={width} />
      ))}
    </div>
  );
}
/** Whose agent it was, for whoever looks for it. */
function AgentOf({ label, children }: { label: string | null; children: ReactElement }) {
  return label ? (
    <Tooltip label={label} side="left">
      {children}
    </Tooltip>
  ) : (
    children
  );
}

export function DriveWriterLabel({ writer, className }: { writer: Writer; className?: string }) {
  const { who } = writer;
  const { name } = useWriters();
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {who === "person" ? (
        <CircleUser className="text-fg3 size-3.5 shrink-0" aria-hidden />
      ) : who === "app" ? null : (
        <AgentIcon agentId={who} iconUrl={null} size={14} className="shrink-0" />
      )}
      <span className="min-w-0 truncate">{name(writer)}</span>
    </span>
  );
}

export function FilePanel({
  id,
  file,
  parts,
  showHistory,
  edit,
  actions,
  onClose,
  onSaved,
}: {
  id: string;
  file: DriveFile;
  parts: { label: string; onOpen?: () => void }[];
  showHistory: boolean;
  edit: boolean;
  actions: Actions;
  onClose: () => void;
  onSaved: (file: DriveFile) => void;
}) {
  const history = useDriveHistory(file);
  const chats = useChats();
  const versions = history.data?.versions ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const [view, setView] = useState<"file" | "changes">("file");
  const [media, setMedia] = useState<HTMLElement | null>(null);
  const index = showHistory
    ? Math.max(
        0,
        versions.findIndex((v) => v.versionId === picked),
      )
    : 0;
  const version = versions[index];
  const versionId = version?.versionId ?? file.versionId;
  const preview = useDrivePreview(versionId);
  const {
    button,
    editor,
    preview: shown,
  } = useDriveEditor(id, file, version?.kind === "deleted" ? undefined : preview.data, index === 0, edit, onSaved);
  const before = versions[index + 1];
  const comparing = index > 0 && view === "changes" && !!before;
  const previous = useDrivePreview(comparing ? before.versionId : null);
  const listRef = useRef<HTMLElement>(null);
  const latest = versions[0];
  const writer = version ?? file;
  const { who } = writer;
  const writers = useWriters();
  const agentOf = writers.agentOf(writer);
  const when = version?.when ?? file.when;
  const age = useVisibleClockValue((now) => (now - when < 60_000 ? "now" : formatCompactAge(when, now)), index === 0);
  const item: Item = { id, path: file.path, file: latest ? { ...file, ...latest } : file };
  const restore = async (target: string) => {
    const answer = await drive.restore({ versionId: target });
    if (!answer.available) {
      toast.error("Couldn’t restore this version.");
      return;
    }
    setPicked(null);
    setView("file");
    refreshDrive();
    onSaved(answer.file);
    listRef.current?.querySelector("button")?.focus();
  };
  const gone = latest?.kind === "deleted" ? versions[1] : undefined;
  const waits = file.waits === "sending" ? "sending…" : file.waits === "full" ? "not sent" : null;
  const text = preview.data?.kind === "text" && preview.data.encoding !== "unknown";
  return (
    <>
      <PathHeader parts={parts} file>
        <span ref={setMedia} className="contents" />
        {index > 0 ? (
          <>
            {text && before ? (
              <SegmentedControl
                aria-label="Show"
                value={view}
                onValueChange={setView}
                options={[
                  { value: "file", label: "File" },
                  { value: "changes", label: "Changes" },
                ]}
              />
            ) : null}
            {version?.here ? (
              // Restoring it would show everybody what this person kept.
              <Button size="compact" onClick={() => void download(drive.export({ versionId }))}>
                Download
              </Button>
            ) : (
              <Button size="compact" onClick={() => void restore(versionId)}>
                Restore
              </Button>
            )}
          </>
        ) : (
          <>
            <Tooltip label={agentOf ?? ""} disabled={!agentOf}>
              <span
                className={cn(
                  "text-fg3 flex items-center gap-1.5 text-xs tabular-nums",
                  gone || waits ? "text-fg2" : "@max-lg/drive-file:hidden",
                )}
              >
                {who !== "person" && who !== "app" && <AgentIcon agentId={who} iconUrl={null} size={14} />}
                <span className="flex items-center gap-1">
                  {gone ? (
                    <span>
                      Deleted<span className="@max-lg/drive-file:hidden"> by</span>
                    </span>
                  ) : null}{" "}
                  <span className={cn("max-w-40 truncate", gone && "@max-lg/drive-file:hidden")}>
                    {gone && writers.name(writer) === "You" ? "you" : writers.name(writer)}
                  </span>{" "}
                  <span>· {waits ?? age}</span>
                </span>
              </span>
            </Tooltip>
            {gone ? (
              <Button size="compact" onClick={() => void restore(gone.versionId)}>
                Restore
              </Button>
            ) : (
              button
            )}
          </>
        )}
        <ItemMenu
          name={driveFileName(file.path)}
          items={itemActions(item, actions).filter(({ label }) => !gone || /^(Download|History)$/.test(label))}
        />
      </PathHeader>
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {editor ??
            (shown ? (
              comparing ? (
                previous.data ? (
                  <DiffHoverPreview
                    embedded
                    path={file.path}
                    patch={buildUnifiedDiffPatch(file.path, previous.data.content ?? "", shown.content ?? "")}
                  />
                ) : previous.error ? (
                  <RetryRow retry={previous.refresh}>Couldn’t load the changes.</RetryRow>
                ) : (
                  <PreviewSkeleton />
                )
              ) : (
                <DrivePreviewBody key={versionId} preview={shown} active actions={media} />
              )
            ) : preview.error ? (
              <RetryRow retry={preview.refresh}>
                {index > 0 ? "Couldn’t open this version." : "Couldn’t open this file."}
              </RetryRow>
            ) : (
              <PreviewSkeleton />
            ))}
        </div>
        {showHistory ? (
          <DriveHistory
            listRef={listRef}
            fileId={file.fileId}
            versions={versions}
            more={history.data?.before != null}
            failed={!!history.error && !history.data}
            onRetry={history.refresh}
            shown={versionId}
            titles={new Map(chats.map((c) => [c.id, c.title]))}
            onPick={setPicked}
            onRestore={(target) => void restore(target)}
            onClose={onClose}
          />
        ) : null}
      </div>
    </>
  );
}
