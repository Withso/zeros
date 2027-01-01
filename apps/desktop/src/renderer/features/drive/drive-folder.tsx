import { Fragment, memo, useState } from "react";
import { Folder, HardDrive, Upload } from "lucide-react";
import { drive, type DriveFile } from "../../platform/drive";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { Button } from "../../shared/ui/primitives";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { FileTypeIcon } from "../agent/composer-editor/file-type-icon";
import { formatCompactAge } from "../agent/format-age";
import { folderKey, loadMoreDriveBin, moreFiles, refreshDrive, useDriveBin, useFolder, warmFolder } from "./drive-data";
import {
  HereHeading,
  RetryRow,
  ROW,
  ItemMenu,
  download,
  itemActions,
  belongsTo,
  type DriveEntry,
  type Actions,
} from "./drive-list";
import { deletionTitle, driveFileName, driveFileFolder, driveSize, fileCount, groupDriveBin } from "./drive-model";
import { DriveRows } from "./drive-rows";
import { FileDetail } from "./drive-cloud-state";
import { useDriveScroll } from "./drive-navigation";

const FolderRow = memo(function FolderRow({
  id,
  path,
  detail,
  file,
  index,
  count,
  actions,
}: {
  id: string;
  path: string;
  detail: string;
  file?: DriveFile;
  index: number;
  count: number;
  actions: Actions;
}) {
  const item = { id, path, file },
    name = driveFileName(path),
    items = itemActions(item, actions);
  const warm = () => {
    if (!file) warmFolder(id, path);
  };
  return (
    <div
      role="listitem"
      aria-posinset={index + 1}
      aria-setsize={count}
      tabIndex={0}
      className={ROW}
      data-drive-item={path}
      onPointerEnter={warm}
      onFocus={warm}
      onClick={() => actions.open(item)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          actions.open(item);
        }
        if (event.key === "F2") {
          event.preventDefault();
          items.find((i) => i.label === "Rename")?.run();
        }
      }}
    >
      {file ? (
        <FileTypeIcon name={file.path} size={14} />
      ) : (
        <Folder className="text-fg2 size-3.5 shrink-0" aria-hidden />
      )}
      <span className="text-fg1 min-w-0 truncate text-sm">{name}</span>
      <span className="text-fg2 relative ml-auto flex shrink-0 items-center justify-end text-xs tabular-nums">
        <span className="group-focus-within/drive-row:opacity-0 group-hover/drive-row:opacity-0 group-has-[[data-state=open]]/drive-row:opacity-0">
          {file ? <FileDetail file={file} /> : detail}
        </span>
        <span
          className="absolute -right-1 flex opacity-0 group-focus-within/drive-row:opacity-100 group-hover/drive-row:opacity-100 has-[[data-state=open]]:opacity-100"
          onClick={(event) => event.stopPropagation()}
        >
          <ItemMenu name={name} items={items} />
        </span>
      </span>
    </div>
  );
});
export function FolderContents({
  entry,
  folder,
  actions,
  onUpload,
}: {
  entry: DriveEntry;
  folder: string;
  actions: Actions;
  onUpload: () => void;
}) {
  const { id } = entry;
  const { data, error, refresh } = useFolder(id, folder);
  const ref = useDriveScroll(folderKey(id, folder));
  const rows = data
    ? [
        ...data.folders.map(({ path, files }) => ({ id, path, key: path, detail: fileCount(files), file: undefined })),
        ...data.files.map((file) => ({ id, path: file.path, key: file.path, detail: driveSize(file.bytes), file })),
      ]
    : [];
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2"
      data-drive-folder=""
      ref={ref}
      aria-busy={!data && !error}
    >
      <div>
        {error && !data ? <RetryRow retry={refresh}>Couldn’t load this folder.</RetryRow> : null}
        <div role="list" aria-label="Files">
          <DriveRows scroll={ref} rows={rows} size={36} actions={actions}>
            {({ id, path, detail, file, key }, index) => (
              <FolderRow
                key={key}
                id={id}
                path={path}
                detail={detail}
                file={file}
                index={index}
                count={rows.length}
                actions={actions}
              />
            )}
          </DriveRows>
        </div>
        {data?.after ? (
          <Button
            variant="ghost"
            className="text-fg2 justify-start font-normal"
            onClick={() => void moreFiles(id, folder).catch(() => toast.error("Couldn’t load files."))}
          >
            Show more
          </Button>
        ) : null}
      </div>
      {data && !data.files.length && !data.folders.length ? (
        <div className="flex flex-1 items-center justify-center pb-12">
          <EmptyState
            icon={HardDrive}
            title="No files yet"
            action={
              <Button variant="secondary" onClick={onUpload}>
                <Upload />
                Upload
              </Button>
            }
          >
            Files here are for {belongsTo(entry).replace("Every", "every").replace("Only", "only")}.
          </EmptyState>
        </div>
      ) : null}
    </div>
  );
}
export async function undo(groupId: string) {
  const answer = await drive.undoDelete({ groupId });
  if (!answer.available) {
    toast.error("Couldn’t restore", { description: answer.message });
    return;
  }
  if (answer.besideCount) toast("Restored under a new name", { description: answer.beside.join(", ") });
  refreshDrive();
}
export function DriveBin({ entry, onClose }: { entry: DriveEntry; onClose: () => void }) {
  const { data, error, refresh } = useDriveBin(entry.id);
  const [busy, setBusy] = useState<string | null>(null);
  const all = groupDriveBin(data?.files ?? []);
  const groups = [...all.filter(({ files }) => !files[0]!.here), ...all.filter(({ files }) => files[0]!.here)];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent dismissable>
        <DialogHeader>
          <DialogTitle>Deleted files</DialogTitle>
          <DialogDescription>{entry.name} keeps them for 30 days.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="-mx-2 flex flex-col">
            {error && !data ? <RetryRow retry={refresh}>Couldn’t load deleted files.</RetryRow> : null}
            {data && !data.files.length ? <span className="text-fg3 px-2 text-xs">No deleted files</span> : null}
            {groups.map((group, index) => {
              const file = group.files[0]!;
              return (
                <Fragment key={group.groupId}>
                  {file.here && !groups[index - 1]?.files[0]!.here ? <HereHeading /> : null}
                  <div className="flex h-9 min-w-0 items-center gap-3 px-2">
                    {file.groupFolder ? (
                      <Folder className="text-fg2 size-3.5 shrink-0" aria-hidden />
                    ) : (
                      <FileTypeIcon name={file.path} size={14} />
                    )}
                    <span className="flex min-w-0 items-baseline gap-3">
                      <span className="text-fg1 min-w-0 truncate text-xs">{deletionTitle(group)}</span>
                      <span className="text-fg3 min-w-0 shrink-2 truncate text-xs">
                        {file.groupFolder
                          ? fileCount(group.count)
                          : group.count === 1
                            ? driveFileFolder(file.path)
                            : null}
                      </span>
                    </span>
                    <span className="text-fg3 ml-auto shrink-0 text-xs tabular-nums">
                      {formatCompactAge(file.when)}
                    </span>
                    <Button
                      variant="secondary"
                      size="compact"
                      loading={busy === group.groupId}
                      disabled={!!busy}
                      onClick={() => {
                        setBusy(group.groupId);
                        void (
                          file.here
                            ? download(
                                file.groupFolder
                                  ? drive.downloadFolder({
                                      id: entry.id,
                                      folder: file.groupFolder,
                                      groupId: group.groupId,
                                    })
                                  : drive.export({ versionId: file.versionId }),
                              )
                            : undo(group.groupId)
                        ).finally(() => setBusy(null));
                      }}
                    >
                      {file.here ? "Download" : "Restore"}
                    </Button>
                  </div>
                </Fragment>
              );
            })}
            {data?.more ? (
              <Button
                variant="ghost"
                className="text-fg2 justify-start font-normal"
                onClick={() => void loadMoreDriveBin(entry.id).catch(() => toast.error("Couldn’t load deleted files."))}
              >
                Show more
              </Button>
            ) : null}
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
