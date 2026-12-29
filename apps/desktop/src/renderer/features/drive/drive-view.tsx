import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Files, FolderOpen, Search, SearchX, Upload, X } from "lucide-react";

import { revealInFinder } from "../../platform/app";
import { drive, type DriveFile, type DriveSource, type DriveUnavailable, type DriveUpload } from "../../platform/drive";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { Button, IconButton, Input, Switch } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { ZerosSpinner } from "../../shared/ui/loading";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import type { Project } from "../../state/projects-store";
import { loadMoreDriveBin, loadMoreDriveFiles, refreshDrive, useDriveBin, useDriveListing, useDriveSearch, type DriveListing } from "./drive-data";
import {
  answeredUploads,
  deletionTitle,
  driveFileName,
  driveSize,
  fileCount,
  groupDriveBin,
  groupDriveFiles,
  refusalText,
  unavailableText,
  uploadFailureText,
  writerName,
} from "./drive-model";
import { DriveNameDialog } from "./drive-name-dialog";
import { DriveDeletionRow, DriveFileRow, type DriveFileActions } from "./drive-row";

/** Deleting more than this at once is offered back as one. */
const MANY_DELETED = 20;

/** The project's files, for every agent and member. */
export function DriveView({ project, active, onOpenFile }: {
  project: Project;
  active: boolean;
  onOpenFile: (file: DriveFile) => void;
}) {
  const { repoRoot } = project;
  const listing = useDriveListing(repoRoot, active);
  if (listing.data && !listing.data.available) {
    const text = unavailableText(listing.data.reason);
    return text ? <EmptyState icon={Files} className="py-12">{text}</EmptyState> : <DriveFailure onRetry={listing.refresh} />;
  }
  if (!listing.data && listing.error) return <DriveFailure onRetry={listing.refresh} />;
  return <DriveFiles repoRoot={repoRoot} listing={listing.data ?? null} active={active} onOpenFile={onOpenFile} />;
}

function DriveFailure({ onRetry }: { onRetry: () => void }) {
  return (
    <MessageRow tone="error" actions={<Button variant="ghost" size="compact" onClick={onRetry}>Retry</Button>}>
      Couldn’t open the Drive.
    </MessageRow>
  );
}

function DriveFiles({ repoRoot, listing, active, onOpenFile }: {
  repoRoot: string;
  listing: DriveListing | null;
  active: boolean;
  onOpenFile: (file: DriveFile) => void;
}) {
  const [query, setQuery] = useState("");
  const [showDeleted, setShowDeleted] = useState(false);
  const [adding, setAdding] = useState(0);
  const [asking, setAsking] = useState<DriveUpload[]>([]);
  const picker = useRef<HTMLInputElement>(null);
  const search = useDriveSearch(repoRoot, query.trim(), listing?.info.counter ?? 0, active);
  const bin = useDriveBin(repoRoot, active);
  const searching = search.query !== "";
  const groups = useMemo(() => groupDriveFiles(listing?.files ?? [], Date.now()), [listing?.files]);
  const deletions = useMemo(() => groupDriveBin(bin.data?.files ?? []), [bin.data]);
  const many = deletions.find((entry) => entry.count > MANY_DELETED && Date.now() - entry.files[0]!.when < 86_400_000);

  /** The engine names a file after its last part, so an answer goes back to the file's own folder. */
  const upload = useCallback(async (batches: { folder?: string; sources: DriveSource[] }[]) => {
    const results: DriveUpload[] = [];
    let failure: DriveUnavailable["reason"] | null = null;
    setAdding((count) => count + 1);
    for (const { folder, sources } of batches) {
      const answer = await drive.upload({ repoRoot, sources, ...(folder ? { folder } : {}) });
      if (answer.available) results.push(...answer.results);
      else failure = answer.reason;
    }
    setAdding((count) => count - 1);
    if (results.length) refreshDrive(repoRoot);
    if (failure) toast.error("Couldn’t add the files", { description: uploadFailureText(failure) });
    setAsking(results.filter((result) => result.code === "taken" && result.versionId));
    const refused = results.filter((result) => result.code && !(result.code === "taken" && result.versionId));
    if (!refused.length) return;
    toast.warning(refused.length === 1 ? "1 file wasn’t added" : `${refused.length} files weren’t added`, {
      id: `drive-refused:${repoRoot}`,
      duration: Infinity,
      description: refused.slice(0, 4).map((result) => (
        <span key={result.source} className="block">{refusalText(result.path, result.code!)}</span>
      )),
    });
  }, [repoRoot]);
  const uploadFiles = useCallback((files: FileList | null) => {
    const sources = Array.from(files ?? []).flatMap((file) => {
      const source = drive.sourceForFile(file);
      return source ? [{ source }] : [];
    });
    if (sources.length) void upload([{ sources }]);
  }, [upload]);
  const drop = useFileDrop(uploadFiles);

  const undoDeletion = async (groupId: string) => {
    const answer = await drive.undoDelete({ groupId });
    if (answer.available) refreshDrive(repoRoot);
    else toast.error("Couldn’t restore this.");
  };
  const remove = async (file: DriveFile) => {
    const name = driveFileName(file.path);
    const answer = await drive.delete({ files: [{ fileId: file.fileId, versionId: file.versionId }] });
    if (!answer.available) {
      toast.error(`Couldn’t delete ${name}.`);
      return;
    }
    refreshDrive(repoRoot);
    const { groupId } = answer;
    if (!groupId) toast.warning(`${name} just changed, so it stayed.`);
    else toast(`Deleted ${name}`, {
      id: `drive-deleted:${file.fileId}`,
      action: { label: "Undo", onClick: () => void undoDeletion(groupId) },
    });
  };
  const actionsFor = (file: DriveFile): DriveFileActions => ({
    onOpen: () => onOpenFile(file),
    ...(listing ? { onReveal: () => void revealInFinder(`${listing.info.finder}/${file.path}`) } : {}),
    onDownload: () => void drive.export({ fileId: file.fileId }).then((answer) => {
      if (!answer.available) toast.error(`Couldn’t download ${driveFileName(file.path)}.`);
    }),
    onDelete: () => void remove(file),
  });
  const rows = (files: DriveFile[]) =>
    files.map((file) => <DriveFileRow key={file.fileId} file={file} actions={actionsFor(file)} />);

  const empty = listing?.files.length === 0;
  const untouched = empty && bin.data?.files.length === 0;
  const addButton = (
    <Button variant="secondary" loading={adding > 0} onClick={() => picker.current?.click()}>
      <Upload />
      Upload
    </Button>
  );
  return (
    <div className="@container/drive relative flex min-h-96 flex-col" data-drive-view="" {...drop.handlers}>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          uploadFiles(event.target.files);
          event.target.value = "";
        }}
      />
      {untouched ? null : (
        <div className="mb-6 flex flex-wrap items-center gap-2">
          <div className="relative w-70 min-w-45 shrink">
            <Search className="text-fg3 pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" aria-hidden />
            <Input
              type="search"
              aria-label="Search the Drive"
              placeholder="Search files…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !query) return;
                event.stopPropagation();
                setQuery("");
              }}
              className="pr-8 pl-7 [&::-webkit-search-cancel-button]:appearance-none"
            />
            {query ? (
              <IconButton label="Clear search" size="compact" className="absolute top-0.5 right-0.5" onClick={() => setQuery("")}>
                <X />
              </IconButton>
            ) : null}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <label className="text-fg2 mr-2 flex items-center gap-2 text-xs">
              Deleted
              <Switch checked={showDeleted} onCheckedChange={setShowDeleted} aria-label="Show deleted files" />
            </label>
            {listing ? (
              <Button variant="ghost" className="text-fg2" onClick={() => void revealInFinder(listing.info.finder, { open: true })}>
                <FolderOpen />
                Show in Finder
              </Button>
            ) : null}
            {addButton}
          </div>
        </div>
      )}
      {searching ? (
        !search.data ? (
          search.error ? <DriveFailure onRetry={search.refresh} /> : <DriveSkeleton />
        ) : search.data.files.length || search.lines.length || search.searching ? (
          <div className="flex flex-col">
            {search.data.files.length ? (
              <DriveSection label="Names" count={search.data.files.length}>{rows(search.data.files)}</DriveSection>
            ) : null}
            {search.lines.length || search.searching ? (
              <DriveSection label="Inside files" count={search.lines.length} busy={search.searching}>{rows(search.lines)}</DriveSection>
            ) : null}
          </div>
        ) : <EmptyState icon={SearchX} className="py-12">No files match “{search.query}”.</EmptyState>
      ) : !listing ? <DriveSkeleton /> : (
        <>
          {many ? (
            <MessageRow
              className="mb-3"
              actions={<Button variant="ghost" size="compact" onClick={() => void undoDeletion(many.groupId)}>Undo</Button>}
            >
              {writerName(many.files[0]!.who)} deleted {deletionTitle(many)}.
            </MessageRow>
          ) : null}
          <div className="flex flex-col">
            {showDeleted && bin.data ? (
              deletions.length ? (
                <DriveSection label="Deleted" count={deletions.reduce((sum, entry) => sum + entry.count, 0)} hint="Kept for 30 days">
                  {deletions.map((deletion) => (
                    <DriveDeletionRow
                      key={deletion.groupId}
                      deletion={deletion}
                      onRestore={() => void undoDeletion(deletion.groupId)}
                    />
                  ))}
                  {bin.data.more ? (
                    <ShowMore load={() => loadMoreDriveBin(repoRoot)} />
                  ) : null}
                </DriveSection>
              ) : <p className="text-fg3 m-0 px-3 text-xs">No deleted files.</p>
            ) : null}
            {empty ? (
              <EmptyState icon={Files} title="No files yet" action={untouched ? addButton : undefined} className="py-12">
                Drop files here to share them with every agent.
              </EmptyState>
            ) : null}
            {groups.map((group) => (
              <DriveSection key={group.label} label={group.label} count={group.files.length}>
                {rows(group.files)}
              </DriveSection>
            ))}
          </div>
          {listing.more ? <ShowMore load={() => loadMoreDriveFiles(repoRoot)} /> : null}
          {empty ? null : (
            <p className="text-fg3 m-0 px-3 pt-6 text-xs tabular-nums">
              {fileCount(listing.info.files)} · {driveSize(listing.info.current)} on this Mac
            </p>
          )}
        </>
      )}
      {drop.over ? (
        <div
          className="bg-bg3/75 text-fg2 pointer-events-none absolute inset-0 z-2 flex flex-col items-center justify-center gap-1.5 rounded-xl text-xs"
          aria-hidden
        >
          <Upload size={20} />
          <span>Drop to add to the Drive</span>
        </div>
      ) : null}
      <DriveNameDialog
        files={asking}
        onClose={() => setAsking([])}
        onChoose={(choice) => {
          setAsking([]);
          void upload(answeredUploads(asking, choice));
        }}
      />
    </div>
  );
}

function DriveSection({ label, count, hint, busy = false, children }: {
  label: string;
  count: number;
  hint?: string;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col pt-6 first:pt-0">
      <div className="flex items-baseline gap-2 px-3 pb-2">
        <span className="text-fg1 text-sm font-medium">{label}</span>
        {busy ? <ZerosSpinner size={12} label="Searching" className="self-center" />
          : <span className="text-fg2 text-xs tabular-nums">{count}</span>}
        {hint ? <span className="text-fg3 ml-auto text-xs">{hint}</span> : null}
      </div>
      {children}
    </section>
  );
}

function ShowMore({ load }: { load: () => Promise<void> }) {
  return (
    <Button
      variant="ghost"
      className="text-fg2 mt-2 self-start px-3"
      onClick={() => void load().catch(() => toast.error("Couldn’t load more files."))}
    >
      Show more
    </Button>
  );
}

function DriveSkeleton() {
  return (
    <div aria-busy="true" aria-label="Files">
      {["w-32", "w-44", "w-36", "w-52", "w-40"].map((width) => (
        <div key={width} className="flex h-9 items-center gap-3 px-3">
          <SkeletonLine className="size-3.5" />
          <SkeletonLine className={width} />
          <SkeletonLine className="ml-auto w-40" />
        </div>
      ))}
    </div>
  );
}

function useFileDrop(onFiles: (files: FileList) => void) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes("Files");
  const reset = useCallback(() => {
    depth.current = 0;
    setOver(false);
  }, []);
  useEffect(() => {
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
    };
  }, [reset]);
  return {
    over,
    handlers: {
      onDragEnter: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        depth.current += 1;
        setOver(true);
      },
      onDragOver: (event: DragEvent) => {
        if (carriesFiles(event)) event.preventDefault();
      },
      onDragLeave: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setOver(false);
      },
      onDrop: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        reset();
        onFiles(event.dataTransfer.files);
      },
    },
  };
}
