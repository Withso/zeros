import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { HardDrive, Plus } from "lucide-react";
import { drive, type DriveSource, type DriveUpload } from "../../platform/drive";
import { useProjects } from "../../state/use-projects";
import { useAddProject } from "../../shell/add-project-provider";
import { setSidebarCollapsed } from "../../shell/sidebar-collapsed";
import { Button, Input } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { useInternalFeatureActive } from "../settings/internal-features";

import { RetryRow, DriveList, PathHeader, type Actions } from "./drive-list";
import { folderKey, refreshDrive, useDrives } from "./drive-data";
import {
  answeredUploads,
  driveFileFolder,
  driveFileName,
  fileCount,
  refusalText,
  uploadFailureText,
} from "./drive-model";
import { readTree, remember, type Selection } from "./drive-navigation";
import { DriveTree, type Naming } from "./drive-tree";
import { DriveBin, FolderContents, undo } from "./drive-folder";
import { DriveNameDialog } from "./drive-name-dialog";
import { FilePanel } from "./drive-file-page";
import { DriveEnded, DriveOffline, DriveOrganization, ShareRow, StorageRow, shareLabel } from "./drive-cloud-state";

export function useDriveTab(active: boolean, remote: boolean, personal: boolean | undefined) {
  const enabled = useInternalFeatureActive("drive");

  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [selection, select] = useState<Selection | null>(() => readTree().selected);
  const note = remote
    ? "Drives on other computers come later."
    : !personal
      ? "Drives for organizations come later."
      : null;
  const offline = !!useDrives().data?.offline;
  const known = remote || personal !== undefined;
  const open = active && enabled && known && !note && !!selection;
  return {
    open,
    sidebar: open ? <div ref={setSlot} className="absolute inset-0 flex min-w-0" /> : null,
    page:
      active && enabled && known ? (
        <div className="bg-bg1 @container/drive-file flex min-h-0 min-w-0 flex-1 flex-col">
          {note ? (
            <>
              <PathHeader parts={[{ label: "Drive" }]} />
              <div className="flex flex-1 items-center justify-center pb-12">
                <EmptyState icon={HardDrive}>{note}</EmptyState>
              </div>
            </>
          ) : (
            <DriveOffline.Provider value={offline}>
              <LocalDrives selection={selection} select={select} slot={slot} />
            </DriveOffline.Provider>
          )}
        </div>
      ) : null,
  };
}

function LocalDrives({
  selection,
  select,
  slot,
}: {
  selection: Selection | null;
  select: Dispatch<SetStateAction<Selection | null>>;
  slot: HTMLElement | null;
}) {
  const { projects } = useProjects();
  const { openProject } = useAddProject();
  const { data, error, refresh } = useDrives();
  const [query, setQuery] = useState("");
  const [opened, setOpened] = useState(() => new Set<string>(readTree().opened));
  const [naming, setNaming] = useState<Naming | null>(null);
  const [bin, setBin] = useState(false);
  const [asking, setAsking] = useState<Record<string, boolean>>({});
  const [existing, setExisting] = useState<{ id: string; files: DriveUpload[] } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const order = (id: string) => projects.findIndex((p) => p.canonicalId === id || p.id === id);
  const entries = (data?.drives ?? [])
    .map((entry) => ({ ...entry, project: projects[order(entry.id)] }))
    .sort((a, b) => {
      const rank = (entry: typeof a) =>
        entry.project
          ? order(entry.id)
          : projects.length + ["project", "private", "project-private", "bot", "organization"].indexOf(entry.kind);
      return rank(a) - rank(b);
    });
  const entry = entries.find((e) => selection?.id === e.id);
  const share = entry?.share;
  const asks = !!share && (asking[entry!.id] ?? !share.answered);
  const ask = (on: boolean) => setAsking((current) => ({ ...current, [entry!.id]: on }));
  useEffect(() => {
    remember(selection, opened);
  }, [selection, opened]);
  useEffect(() => {
    if (data && selection && !entry && data.ended?.id !== selection.id) select(null);
  }, [data, entry, selection, select]);
  const ended = selection && data?.ended?.id === selection.id ? data.ended : null;
  const full = data?.full ? <StorageRow upgrade={data.full.upgrade ? () => {} : undefined} /> : null;
  function expand(id: string, path: string, open = true) {
    setOpened((previous) => {
      const next = new Set(previous);
      if (!open) next.delete(folderKey(id, path));
      for (let folder = open ? path : driveFileFolder(path); open || path; folder = driveFileFolder(folder)) {
        next.add(folderKey(id, folder));
        if (!folder) break;
      }
      return next;
    });
  }
  const go = (next: Selection | null, open = true) => {
    if (next) {
      expand(next.id, next.folder, open);
      if (!selection) setSidebarCollapsed(false);
    }
    setNaming(null);
    setBin(false);
    setQuery("");
    select(next);
  };
  const begin = (value: Naming) => {
    setSidebarCollapsed(false);
    setQuery("");
    expand(value.id, value.create ? value.path : driveFileFolder(value.path));
    setNaming(value);
  };
  const onName = async (name: string | null) => {
    if (!naming || name === null) {
      setNaming(null);
      return;
    }
    const { id, path, kind, fileId, create } = naming;
    if (!name.trim() || /[\\/]/.test(name)) {
      toast.error(create ? "Couldn’t create" : "Couldn’t rename", { description: "Choose a name without slashes." });
      return;
    }
    const result = create
      ? await drive.create({ id, path: path ? path + "/" + name : name, kind })
      : await drive.rename({ id, path, kind, fileId, name });
    if (!result.available) {
      toast.error(create ? "Couldn’t create" : "Couldn’t rename", {
        description:
          result.message ??
          refusalText(
            name,
            result.reason === "off" ||
              result.reason === "organization" ||
              result.reason === "remote" ||
              result.reason === "cloud"
              ? "io"
              : result.reason,
          ),
      });
      return;
    }
    refreshDrive();
    if (create) {
      const file = "file" in result ? result.file : undefined;
      go({ id, folder: kind === "folder" ? result.path : driveFileFolder(result.path), file, edit: !!file });
      return;
    }
    setNaming((current) => (current === naming ? null : current));
    const moved = (p: string) => (p === path || p.startsWith(path + "/") ? result.path + p.slice(path.length) : p);
    select((current) => {
      if (!current || current.id !== id) return current;
      if (kind === "file")
        return current.file && current.file.fileId === fileId
          ? { ...current, file: { ...current.file, path: result.path } }
          : current;
      const folder = moved(current.folder);
      return folder === current.folder
        ? current
        : { ...current, folder, file: current.file && { ...current.file, path: moved(current.file.path) } };
    });
    if (kind === "folder")
      setOpened(
        (current) =>
          new Set(
            [...current].map((key) => {
              try {
                const [owner, folder] = JSON.parse(key);
                return owner === id ? folderKey(id, moved(folder)) : key;
              } catch {
                return key;
              }
            }),
          ),
      );
  };
  const handlers = useRef<Actions>();
  handlers.current = {
    open: ({ id, path, file }, history) => go({ id, folder: file ? driveFileFolder(path) : path, file, history }),
    rename: ({ id, path, file }) => begin({ id, path, kind: file ? "file" : "folder", fileId: file?.fileId }),
    download: async ({ id, path, file }) => {
      const result = file
        ? await drive.export({ fileId: file.fileId })
        : await drive.downloadFolder({ id, folder: path });
      if (!result.available) toast.error("Couldn’t download", { description: result.message });
      else if (result.saved) toast("Downloaded " + driveFileName(result.saved));
    },
    remove: async ({ id, path, file }) => {
      const result = file ? await drive.delete({ files: [file] }) : await drive.deleteFolder({ id, folder: path });
      if (!result.available) {
        toast.error("Couldn’t delete", { description: result.message });
        return;
      }
      const { groupId, count } = result;
      const skipped = typeof result.skipped === "number" ? result.skipped : result.skipped.length;
      const kept = "kept" in result && result.kept;
      const label = driveFileName(path);
      const restore = async () => {
        if (groupId) await undo(groupId);
        else if (!file) {
          const answer = await drive.create({ id, path, kind: "folder" });
          if (!answer.available) toast.error("Couldn’t restore");
          refreshDrive();
        }
      };
      if (!count && (file || kept || skipped)) {
        toast.error("Couldn’t delete", { description: "The files changed and stayed in place." });
        refreshDrive();
        return;
      }
      toast(kept || skipped ? "Deleted " + count + " files" : "Deleted " + label, {
        description: skipped
          ? skipped + " changed and stayed in place."
          : kept
            ? "Some items stayed in " + label + "."
            : undefined,
        action: groupId || (!kept && !skipped && !file) ? { label: "Undo", onClick: () => void restore() } : undefined,
      });
      refreshDrive();
      select((current) =>
        current?.id === id &&
        (file
          ? current.file?.fileId === file.fileId
          : !kept && (current.folder === path || current.folder.startsWith(path + "/")))
          ? { id, folder: driveFileFolder(path) }
          : current,
      );
    },
  };
  const actions = useMemo<Actions>(
    () => ({
      open: (item, history) => handlers.current!.open(item, history),
      rename: (item) => handlers.current!.rename(item),
      download: (item) => handlers.current!.download(item),
      remove: (item) => handlers.current!.remove(item),
    }),
    [],
  );
  async function upload(id: string, folder: string, sources: DriveSource[]) {
    const answer = await drive.upload({ id, folder, sources });
    if (!answer.available) {
      toast.error("Couldn’t upload", { description: answer.message ?? uploadFailureText(answer.reason) });
      return;
    }
    const files = answer.results.filter((f) => f.code === "taken");
    if (files.length) setExisting({ id, files });
    const refused = answer.results.flatMap((f) => (f.code && f.code !== "taken" ? [refusalText(f.path, f.code)] : []));
    if (refused.length === 1) toast.error(refused[0]);
    else if (refused.length) toast.error("Couldn’t upload " + refused.length + " files", { description: refused[0] });
    refreshDrive();
  }
  const folder = selection?.folder ?? "";
  const onUpload = () => picker.current?.click();
  const tree = selection ? (
    <DriveTree
      entries={entries}
      selection={selection}
      opened={opened}
      naming={naming}
      query={query}
      actions={actions}
      onToggle={(id, folder, expand) => go({ id, folder }, expand)}
      onCreate={(kind) => begin({ id, path: folder, kind, create: true })}
      onName={onName}
      onQuery={(value) => {
        setQuery(value);
        setNaming(null);
      }}
      onBin={() => setBin(true)}
      share={
        share && !asks
          ? { label: shareLabel(share.targets), run: () => (go({ id: entry!.id, folder: "" }), ask(true)) }
          : undefined
      }
      onUpload={onUpload}
      closed={!entry}
    />
  ) : null;
  const parts: { label: string; onOpen?: () => void }[] = [{ label: "Drive", onOpen: () => go(null) }];
  if (!selection || !entry)
    return (
      <>
        {selection && ended && slot ? createPortal(tree, slot) : null}
        <PathHeader parts={parts} />
        {ended ? null : full}
        {ended ? (
          <DriveEnded name={ended.name} />
        ) : error && !data ? (
          <RetryRow retry={refresh}>Couldn’t load drives.</RetryRow>
        ) : data && !entries.length ? (
          <div className="flex flex-1 items-center justify-center pb-12">
            <EmptyState
              icon={HardDrive}
              title="No drives yet"
              action={
                <Button variant="secondary" onClick={() => void openProject()}>
                  <Plus />
                  Add project
                </Button>
              }
            >
              Every project gets its own drive.
            </EmptyState>
          </div>
        ) : (
          <DriveList entries={entries} onOpen={actions.open} />
        )}
      </>
    );
  const { id, file } = selection;
  parts.push({ label: entry.name, onOpen: () => go({ id, folder: "" }) });
  const segments = folder ? folder.split("/") : [];
  segments.forEach((label, i) =>
    parts.push({ label, onOpen: () => go({ id, folder: segments.slice(0, i + 1).join("/") }) }),
  );
  if (file) parts.push({ label: driveFileName(file.path) });
  return (
    <DriveOrganization.Provider value={entry.organizationId}>
      {slot && createPortal(tree, slot)}
      {file ? (
        <FilePanel
          key={file.fileId}
          id={id}
          file={file}
          parts={parts}
          showHistory={!!selection.history}
          edit={!!selection.edit}
          actions={actions}
          onClose={() => select({ ...selection, history: false })}
          onSaved={(next) =>
            select((current) =>
              current?.file?.fileId === file.fileId
                ? { ...current, folder: driveFileFolder(next.path), file: next }
                : current,
            )
          }
        />
      ) : (
        <>
          <PathHeader parts={parts} />
          {full}
          {asks && !folder ? (
            <ShareRow
              targets={share!.targets}
              onKeep={() => ask(false)}
              onShare={({ organization }) => {
                ask(false);
                const refused = share!.refused ?? 0;
                toast(`Sharing with ${organization}`, {
                  description: refused
                    ? `${fileCount(refused)} ${refused === 1 ? "stays" : "stay"} on this Mac: too large or a key inside.`
                    : undefined,
                  action: { label: "Undo", onClick: () => ask(true) },
                });
              }}
            />
          ) : null}
          <FolderContents entry={entry} folder={folder} actions={actions} onUpload={onUpload} />
        </>
      )}
      {bin ? <DriveBin entry={entry} onClose={() => setBin(false)} /> : null}
      <div hidden>
        <Input
          ref={picker}
          type="file"
          multiple
          onChange={(event) => {
            const sources = Array.from(event.target.files ?? []).flatMap((f) => {
              const source = drive.sourceForFile(f);
              return source ? [{ source }] : [];
            });
            event.target.value = "";
            if (sources.length) void upload(id, folder, sources);
          }}
        />
      </div>
      {existing ? (
        <DriveNameDialog
          files={existing.files}
          onClose={() => setExisting(null)}
          onChoose={(choice) => {
            for (const group of answeredUploads(existing.files, choice))
              void upload(existing.id, group.folder, group.sources);
            setExisting(null);
          }}
        />
      ) : null}
    </DriveOrganization.Provider>
  );
}
