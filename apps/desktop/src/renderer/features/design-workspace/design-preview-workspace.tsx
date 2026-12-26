import { DesignSceneLibrary } from "./design-scene-library";
import type { BoardHistory } from "./design-board-editor";
import { useDocumentActive } from "../../state/use-document-active";
import type { DesignPreviewHost } from "./design-workspace-client";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActualSize, PenTool, RefreshCw, FitFrame } from "./design-icons";
import { DesignPictureCache } from "@zeros/design-runtime/preview-cache";
import { DesignCheckoutPause } from "./design-checkout-state";
import { DesignPictureCanvas } from "./design-picture-canvas";
import { DesignDirectoryPicker } from "./design-directory-menu";
import { DesignPageMenu } from "./design-canvas-controls";
import { DesignFramePicker } from "./design-frame-picker";
import type { DesignPreviewCatalog, DesignPreviewImage } from "@zeros/protocol/cloud-design";
import { useGitRefreshKey } from "../../shell/use-git-refresh-key";
import { WorkbenchTabToolbar } from "../../shell/workbench/tab-status";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { IconButton, PanelHeader, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Tooltip } from "../../shared/ui/primitives";
import { DesignOpeningFrame, useDesignOpening } from "./design-opening-frame";

type Directory = DesignPreviewCatalog["directories"][number];
type Frame = Directory["pages"][number]["frames"][number];

function Picker({ label, value, items, onChange }: {
  label: string; value: string; items: { id: string; title: string }[]; onChange: (id: string) => void;
}) {
  if (!items.length) return null;
  if (label === "Frame" && items.length > 64) return <DesignFramePicker items={items} value={value} onChange={onChange} />;
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} size="compact" className="min-w-0 max-w-40"><SelectValue /></SelectTrigger>
      <SelectContent>
        {items.map(item => <SelectItem key={item.id} value={item.id}>{item.title || item.id}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

// The deck mounts a single reader for the exact active owner and VM lifetime.
// A key change excludes old pixels synchronously. Refresh keeps confirmed data.
function usePreviewRead<T>(active: boolean, key: string | null, refresh: number, read: (signal: AbortSignal, known?: T) => Promise<T>) {
  const confirmed = useRef<{ key: string; value: T }>();
  const [state, setState] = useState<{ key: string; refresh: number; value?: T; error?: boolean }>();
  const request = useRef<(generation: number) => void>();
  useEffect(() => {
    if (!active || !key) return;
    const controller = new AbortController();
    const { signal } = controller;
    if (confirmed.current?.key !== key) confirmed.current = undefined;
    // A checkout watcher and the end of a turn can report the same edits.
    // Let a live read finish and verify only the latest outstanding generation.
    let pending: number | undefined;
    let running = false;
    const drain = async () => {
      if (running) return;
      running = true;
      while (!signal.aborted && pending !== undefined) {
        const generation = pending;
        pending = undefined;
        try {
          const value = await read(signal, confirmed.current?.value);
          if (signal.aborted) return;
          confirmed.current = { key, value };
          setState({ key, refresh: generation, value });
        } catch {
          if (!signal.aborted) setState(previous => ({
            key, refresh: generation, error: true, value: previous?.key === key ? previous.value : undefined,
          }));
        }
      }
      running = false;
    };
    request.current = generation => { pending = generation; void drain(); };
    return () => { request.current = undefined; controller.abort(); };
  }, [active, key, read]);
  useEffect(() => { request.current?.(refresh); }, [active, key, read, refresh]);
  const current = key && state?.key === key ? state : undefined;
  return { value: current?.value, confirmedRefresh: current?.refresh, busy: !!key && current?.refresh !== refresh, error: current?.error && current.refresh === refresh };
}

/** Where a repository was left, with the steps its canvas can undo. */
interface RepositoryPlace {
  selection: { directory?: string; page?: string; frame?: string };
  history: React.MutableRefObject<BoardHistory | undefined>;
}

export function DesignPreviewWorkspace({ host, active }: { host: DesignPreviewHost; active: boolean }) {
  const [selected, select] = useState<string>();
  const places = useRef(new Map<string, RepositoryPlace>());
  const { repositories } = host;
  const repository = selected && repositories.includes(selected) ? selected : repositories[0];
  if (!repository) return null;
  let place = places.current.get(repository);
  if (!place) places.current.set(repository, place = { selection: {}, history: { current: undefined } });
  return <PreviewRepository key={repository} host={host} tabActive={active}
    repository={repository} onRepository={select} place={place} />;
}

function PreviewRepository({ host, repository, onRepository, tabActive, place }: {
  host: DesignPreviewHost;
  place: RepositoryPlace;
  tabActive: boolean;
  repository: string;
  onRepository: (repository: string) => void;
}) {
  // The workspace mount is keyed by owner and boot, this mount by repository.
  // Metadata-only replacements must not restart reads or evict the picture cache.
  const [client] = useState(() => host.open(repository));
  const { folder, repositories } = host;
  const [selection, setSelection] = useState(place.selection);
  const select = (next: RepositoryPlace["selection"]) => setSelection(place.selection = next);
  const [directoryMenu, setDirectoryMenu] = useState(false);
  const [pageMenu, setPageMenu] = useState(false);
  const [actualSize, setActualSize] = useState(false);
  const [retry, setRetry] = useState(0);
  const active = useDocumentActive(tabActive);
  useEffect(() => { setPageMenu(false); setDirectoryMenu(false); }, [active, selection.directory]);
  const { opening, reveal } = useDesignOpening(active);
  const generation = useGitRefreshKey(folder, folder, active);
  const refresh = generation + retry;
  const load = useCallback(async (signal: AbortSignal, known?: DesignPreviewCatalog) => {
    const next = await client.catalog(signal);
    // Conflict markers can invalidate registration. Keep a suspended editor
    // bound to the last confirmed directory until Git has resolved the files.
    if (next.conflicts && known) return { ...known, conflicts: next.conflicts };
    if (!known || next.editing !== known.editing || next.liveApp !== known.liveApp || next.interaction !== known.interaction || next.board !== known.board || next.sheets !== known.sheets) return next;
    // Keep the spatial index when only HTML or a shared dependency changed.
    // A capability change can add placements without changing the canvas hash.
    const directories = next.directories.map((entry, i) => {
      const old = known.directories[i];
      return old && old.directory === entry.directory && old.directoryId === entry.directoryId &&
        old.revision === entry.revision && entry.pages.every((page, index) =>
          !!old.pages[index]?.frames[0]?.placement === !!page.frames[0]?.placement)
        ? old : entry;
    });
    return { ...next, directories };
  }, [client]);
  const catalog = usePreviewRead<DesignPreviewCatalog>(active, repository, refresh, load);
  const conflicts = catalog.value?.conflicts;
  const directories = catalog.value?.directories ?? [];
  const directory = directories.find(item => item.directory === selection.directory) ?? directories[0];
  const page = directory?.pages.find(item => item.id === selection.page) ?? directory?.pages[0];
  const frame = page?.frames.find(item => item.id === selection.frame) ?? page?.frames[0];
  const name = directory?.directory, directoryId = directory?.directoryId, revision = directory?.revision, frameId = frame?.id;
  const canvas = !!page && (!!page.frames.length || !!catalog.value?.board) && page.frames.every(item => item.placement);
  const imageKey = frame && !canvas ? JSON.stringify([folder, repository, name, directoryId, revision, page?.id, frameId]) : null;
  const [pictures] = useState(() => new DesignPictureCache<DesignPreviewImage>());
  useEffect(() => { if (!active) pictures.clear(); }, [active, pictures]);
  const render = useCallback(async (signal: AbortSignal, known?: DesignPreviewImage) => {
    const image = await client.image({
      directory: name!, directoryId: directoryId!, revision: revision!, frameId: frameId!,
    }, signal, known ?? pictures.get(imageKey!));
    if (!signal.aborted) pictures.put(imageKey!, image);
    return image;
  }, [client, name, directoryId, revision, frameId, imageKey, pictures]);
  const image = usePreviewRead<DesignPreviewImage>(active && !conflicts, imageKey, catalog.confirmedRefresh ?? refresh, render);
  const busy = catalog.busy || image.busy;
  const error = catalog.error ? "Couldn’t read Design from this VM." : image.error ? "Couldn’t render this frame. Check the VM’s Chromium installation and frame size." : null;
  const navigation = (
    <>
      {repositories.length > 1 && <Picker label="Repository" items={repositories.map(id => ({ id, title: id }))}
        value={repository} onChange={onRepository} />}
      {catalog.value?.editing && !conflicts && <DesignSceneLibrary key={JSON.stringify([name, directoryId])} client={client}
        active={active && !catalog.error} target={directory && { directory: directory.directory, directoryId: directory.directoryId, revision: directory.revision }}
        refresh={value => { select({ directory: value }); setRetry(v => v + 1); }} />}
      {directory && <DesignDirectoryPicker active={active} open={directoryMenu} setOpen={setDirectoryMenu}
        name={directory.directory} directories={directories.map(item => item.directory)}
        choose={name => { if (name !== directory.directory) select({ directory: name }); }} />}
    </>
  );
  const pagePicker = page && directory && (
    <DesignPageMenu page={page} pages={directory.pages} open={pageMenu} setOpen={setPageMenu}
      active={active} switchPage={page => select({ directory: name, page })} />
  );
  const pause = conflicts && <DesignCheckoutPause workspaceId={folder} path={folder} active={active}
    repository={repositories.length > 1 ? repository : undefined}
    status={{ conflicts, operation: null }} retry={() => setRetry(value => value + 1)} />;
  if (canvas && page && directory) return (
    <>
    {pause}
    <div className={conflicts ? "hidden" : "contents"}>
    <DesignPictureCanvas advanced={catalog.value?.editing} liveApp={catalog.value?.liveApp} history={place.history} visitPage={page => select({ directory: name, page })} interaction={catalog.value?.interaction} board={catalog.value?.board} active={active && !conflicts} opening={opening} onReveal={reveal} key={JSON.stringify([folder, repository, name, directoryId, page.id])}
      workspaceId={folder} client={client} pageMenu={pagePicker} directory={directory} page={page} sheets={!!catalog.value?.sheets} navigation={navigation}
      editable={catalog.value?.layers === true} confirmedRefresh={catalog.confirmedRefresh!} refreshing={catalog.busy} catalogError={!!catalog.error} onRefresh={() => setRetry(value => value + 1)} />
    </div>
    </>
  );
  if (pause) return pause;
  const zoom = actualSize ? "Fit frame" : "Actual size";
  return (
    <>
      <WorkbenchTabToolbar>
        <PanelHeader size="window" role="group" aria-label="Design preview" className="zd-design-directory-pill min-w-0">
          {navigation}
          {pagePicker}
          {frame && <Picker label="Frame" items={page!.frames} value={frame.id}
            onChange={frame => select({ directory: name, page: page!.id, frame })} />}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <Tooltip label={zoom}><IconButton label={zoom} disabled={!frame} onClick={() => setActualSize(value => !value)}>
              {actualSize ? <FitFrame /> : <ActualSize />}
            </IconButton></Tooltip>
            <Tooltip label="Refresh preview"><IconButton label="Refresh preview" disabled={busy} onClick={() => setRetry(value => value + 1)}>
              <RefreshCw />
            </IconButton></Tooltip>
          </div>
        </PanelHeader>
      </WorkbenchTabToolbar>
      <section className="bg-bg1 relative flex min-h-0 min-w-0 flex-1 flex-col" aria-busy={busy} aria-label="Read-only Design preview">
        {error && <div role="alert" className="text-fg2 px-3 py-2 text-xs">{error}</div>}
        {image.value && frame ? <PreviewPixels key={imageKey} frame={frame} image={image.value} actualSize={actualSize} />
          : busy && active ? <DesignOpeningFrame opening={opening} />
          : active && !error ? <EmptyState icon={PenTool}>{directory ? "This page has no HTML frames." : "No current Design folders found in this repository."}</EmptyState> : null}
      </section>
    </>
  );
}

function PreviewPixels({ frame, image, actualSize }: { frame: Frame; image: DesignPreviewImage; actualSize: boolean }) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-auto p-4">
      <img alt={frame.title || frame.id} draggable={false} src={`data:image/png;base64,${image.png}`}
        className={actualSize ? "m-auto max-w-none shrink-0" : "m-auto max-h-full max-w-full object-contain"}
        width={frame.width} height={frame.height} />
    </div>
  );
}
