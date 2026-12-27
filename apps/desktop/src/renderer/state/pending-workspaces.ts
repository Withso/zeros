// ──────────────────────────────────────────────────────────
// Pending workspaces — optimistic create + "setting up" settling window
// ──────────────────────────────────────────────────────────
//
// Workspace creation is an engine RPC (`workspace.create`) that runs git
// fetch + `worktree add` + file seeding — normally ~1s, occasionally several.
// The create surfaces used to BLOCK on it (dialog spinner, disabled button),
// so a click produced nothing visible until the whole RPC resolved.
//
// This store makes creation feel instant, in two phases:
//
//   1. CREATING — beginPendingCreate() the moment the user clicks. The top
//      bar renders a "Setting up workspace…" tab for it immediately; the
//      dispatcher closes right away. finishPendingCreate() removes it only
//      after the authoritative row is ingested or exact recovery proves the
//      create unavailable.
//   2. SETTLING — markWorkspaceSettling(path) before navigating to the prepared
//      destination. While a folder is settling,
//      Workbench hides both tab rows (Open file/Changes/Review and
//      Setup/Run/Terminal) behind "Setting up workspace" loading rows, then
//      reveals everything at once when the surface's first data is in
//      (clearWorkspaceSettling — driven by Workbench after the row exists and
//      its first cold surface read settles).
//
// Renderer-local by design: a create initiated on THIS device is the only
// one that needs optimistic feedback here; workspaces created elsewhere
// arrive via the engine's DB_CHANGED broadcast as before.
// ──────────────────────────────────────────────────────────

import { useMemo, useSyncExternalStore } from "react";
import { cloudWorkspaceDocument, subscribeCloudWorkspaces } from "./cloud-workspace-catalog";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../platform/git";
import type { OwnSectionId } from "./sidebar-sections";
import { create } from "zustand";

export interface PendingWorkspaceCreate {
  /** Renderer-unique handle for this in-flight create. */
  token: string;
  repoRoot: string;
  repoSlug: string;
  /** Optional only for old test/cache shapes; newly prepared rows always set it. */
  kind?: "code" | "design";
  /** Captured at click time so switching organizations while prepare is in
   * flight cannot move the optimistic row to another tenant. */
  organizationId?: string | null;
  placement?: "local" | "cloud";
  /** Honest cloud-create label before the server allocates a name and id. */
  label?: string;
  /** Display-only repository before its first cloud workspace is confirmed. */
  repository?: { name: string; originUrl: string };
  /** The announced final path (workspace.prepareCreate) — known before
   *  checkout, but not created until workspace.create owns the operation. */
  path?: string;
  /** The reserved branch name, which also names the workspace's folder. */
  branch?: string;
  /** The number prepare reserved (`w-<n>`), known from the first frame. */
  number?: number;
  /** The own sidebar section chosen in Create: the row shows there from the first frame. */
  sectionId?: OwnSectionId;
  startedAt: number;
}

interface PendingWorkspacesState {
  creates: PendingWorkspaceCreate[];
  /** Folders (worktree paths) whose workspace just landed and whose workbench
   *  surface is still assembling. Value = when settling started. */
  settlingFolders: Record<string, number>;
  /** Workspace ids whose archive OR permanent-delete is in flight. */
  archivingIds: Record<string, number>;
  /** Local archive intent hides live rows immediately without changing the
   * confirmed workspace cache. Permanent deletion keeps its busy row visible. */
  archiveIntents: Record<string, number>;
  /** What an archive intent shows under Archived until the archive is
   * confirmed: the live row as it was at the click, archived at that moment. */
  archivingRows: Record<string, Workspace>;
  /** Archives the user undid with Unarchive before they finished. The row is
   * live again and shows no busy state; archive-actions settles the operation. */
  archiveReverts: Record<string, number>;
  /** Renderer-local presentation intent while workspace.setMode is queued or
   * initializing its first Design document. Kept separate from confirmed
   * Workspace rows so server state never becomes optimistic. */
  modeSwitches: Record<
    string,
    {
      token: string;
      mode: "code" | "design";
      startedAt: number;
    }
  >;
}

export const usePendingWorkspacesStore = create<PendingWorkspacesState>(() => ({
  creates: [],
  settlingFolders: {},
  archivingIds: {},
  archiveIntents: {},
  archivingRows: {},
  archiveReverts: {},
  modeSwitches: {},
}));

let tokenCounter = 0;

/** Register an in-flight create and get its token. Call synchronously in the
 *  click handler, BEFORE the RPC, so the pending tab renders this frame. */
export function beginPendingCreate(args: {
  token?: string;
  repoRoot: string;
  repoSlug: string;
  kind?: "code" | "design";
  organizationId?: string | null;
  placement?: "local" | "cloud";
  label?: string;
  repository?: { name: string; originUrl: string };
  path?: string;
  branch?: string;
  number?: number;
  sectionId?: OwnSectionId;
}): string {
  const { token = `pwc-${Date.now().toString(36)}-${++tokenCounter}`, ...row } = args;
  usePendingWorkspacesStore.setState((s) => s.creates.some(create => create.token === token) ? s : ({
    creates: [
      ...s.creates,
      {
        token,
        ...row,
        kind: args.kind === "design" ? "design" : "code",
        startedAt: Date.now(),
      },
    ],
  }));
  return token;
}

/** Bind a receipt's exact identity before publishing its confirmed catalog row.
 * Shared selectors then replace the placeholder without double-counting it. */
export function bindPendingCreate(token: string, path: string): void {
  usePendingWorkspacesStore.setState(state => state.creates.some(create => create.token === token && create.path !== path)
    ? { creates: state.creates.map(create => create.token === token ? { ...create, path } : create) }
    : state);
}

/** Remove an in-flight create after authoritative publication/rollback.
 * Idempotent. */
export function finishPendingCreate(token: string): void {
  usePendingWorkspacesStore.setState((s) =>
    s.creates.some((c) => c.token === token)
      ? { creates: s.creates.filter((c) => c.token !== token) }
      : s,
  );
}

/** Before navigation: mark the announced path as settling so Workbench shows
 * its loading rows from the destination's first frame. */
export function markWorkspaceSettling(folder: string): void {
  usePendingWorkspacesStore.setState((s) => ({
    settlingFolders: { ...s.settlingFolders, [folder]: Date.now() },
  }));
}

/** Workbench declares the confirmed row's cold surface ready (or failed open).
 * Idempotent. */
export function clearWorkspaceSettling(folder: string): void {
  usePendingWorkspacesStore.setState((s) => {
    if (!(folder in s.settlingFolders)) return s;
    const next = { ...s.settlingFolders };
    delete next[folder];
    return { settlingFolders: next };
  });
}

/** In-flight creates for one repository (the top bar's pending tabs).
 *  Selects the stable list and derives per-repo in useMemo — a filter inside
 *  the selector would return a fresh array per snapshot (unstable-snapshot
 *  re-render churn under useSyncExternalStore). */
export function usePendingCreatesFor(
  repoSlug: string | null,
): PendingWorkspaceCreate[] {
  const creates = usePendingWorkspacesStore((s) => s.creates);
  return useMemo(
    () =>
      repoSlug ? creates.filter((c) => c.repoSlug === repoSlug) : EMPTY_CREATES,
    [creates, repoSlug],
  );
}

const EMPTY_CREATES: PendingWorkspaceCreate[] = [];

/** ALL in-flight creates across every repository — for cross-repo consumers
 *  (Dashboard "Setting up…" placeholders, home-sidebar repo counts). The store
 *  holds one immutable `creates` array replaced on each change, so selecting it
 *  directly is snapshot-stable (no per-render filtering). */
export function usePendingCreatesAll(): PendingWorkspaceCreate[] {
  return usePendingWorkspacesStore((s) => s.creates);
}

/** Is the exact announced worktree still being provisioned by the engine?
 * Unlike `settlingFolders`, this is lifecycle state: agents must not spawn
 * into the path until the create publishes, but the provisional chat UI may
 * render and accept a queued message immediately. */
export function useWorkspaceProvisioning(folder: string | null): boolean {
  const local = usePendingWorkspacesStore(
    (state) =>
      !!folder && state.creates.some((create) => create.path === folder),
  );
  const cloud = useSyncExternalStore(subscribeCloudWorkspaces, () => cloudWorkspaceProvisioning(folder), () => false);
  return local || cloud;
}

function cloudWorkspaceProvisioning(folder: string | null | undefined): boolean {
  const target = parseCloudWorkspaceKey(folder);
  if (!target) return false;
  const document = cloudWorkspaceDocument(target);
  return !document || !["ready", "busy"].includes(document.status);
}

/** A Local create announced this folder, but `git worktree add` may not have
 * made it yet, so reading it fails. Cloud provisioning is a VM lifecycle with
 * its own reads and is not included. */
function localCreateFor(
  creates: readonly PendingWorkspaceCreate[],
  folder: string | null | undefined,
): boolean {
  return (
    !!folder &&
    !parseCloudWorkspaceKey(folder) &&
    creates.some((create) => create.placement !== "cloud" && create.path === folder)
  );
}

export function isLocalWorkspaceCreating(folder: string | null | undefined): boolean {
  return localCreateFor(usePendingWorkspacesStore.getState().creates, folder);
}

export function useLocalWorkspaceCreating(folder: string | null | undefined): boolean {
  return usePendingWorkspacesStore((state) => localCreateFor(state.creates, folder));
}

/** Imperative exact-key provisioning check for event handlers. */
export function isWorkspaceProvisioning(
  folder: string | null | undefined,
): boolean {
  if (!folder) return false;
  if (cloudWorkspaceProvisioning(folder)) return true;
  return usePendingWorkspacesStore
    .getState()
    .creates.some((create) => create.path === folder);
}

/** Synchronous first-paint kind for a prepared path before its authoritative
 * Workspace row lands. */
export function pendingWorkspaceKind(
  folder: string | null | undefined,
): "code" | "design" | null {
  if (!folder) return null;
  return (
    usePendingWorkspacesStore
      .getState()
      .creates.find((create) => create.path === folder)?.kind ?? null
  );
}

export function usePendingWorkspaceKind(
  folder: string | null | undefined,
): "code" | "design" | null {
  return usePendingWorkspacesStore(
    (state) =>
      state.creates.find((create) => create.path === folder)?.kind ?? (folder ? state.modeSwitches[folder]?.mode : null) ?? null,
  );
}

// ── Code / Design presentation transitions ────────────────────────────────

/** Publish the user's requested selection/busy state before the engine RPC.
 * The mounted surface remains keyed by the confirmed Workspace row until the
 * response commits atomically. The opaque token prevents an older completion
 * from clearing a newer intent. */
export function beginWorkspaceModeSwitch(
  workspaceId: string,
  mode: "code" | "design",
): string {
  const token = `pwm-${Date.now().toString(36)}-${++tokenCounter}`;
  usePendingWorkspacesStore.setState((state) => ({
    modeSwitches: {
      ...state.modeSwitches,
      [workspaceId]: { token, mode, startedAt: Date.now() },
    },
  }));
  return token;
}

/** Clear only the matching request. Idempotent and stale-completion safe. */
export function finishWorkspaceModeSwitch(
  workspaceId: string,
  token: string,
): void {
  usePendingWorkspacesStore.setState((state) => {
    if (state.modeSwitches[workspaceId]?.token !== token) return state;
    const modeSwitches = { ...state.modeSwitches };
    delete modeSwitches[workspaceId];
    return { modeSwitches };
  });
}

export function pendingWorkspaceMode(
  workspaceId: string | null | undefined,
): "code" | "design" | null {
  if (!workspaceId) return null;
  return (
    usePendingWorkspacesStore.getState().modeSwitches[workspaceId]?.mode ??
    null
  );
}

export function usePendingWorkspaceMode(
  workspaceId: string | null | undefined,
): "code" | "design" | null {
  return usePendingWorkspacesStore(
    (state) =>
      (workspaceId ? state.modeSwitches[workspaceId]?.mode : undefined) ??
      null,
  );
}

/** Is this folder's freshly-created surface still assembling? */
export function useWorkspaceSettling(folder: string | null): boolean {
  return usePendingWorkspacesStore(
    (s) => !!folder && folder in s.settlingFolders,
  );
}

/** Non-hook surface-settling check for imperative presentation call sites.
 * This must not gate lifecycle actions: a confirmed Workspace row can be
 * archived even while Workbench is still assembling its first snapshot. */
export function isWorkspaceSettling(
  folder: string | null | undefined,
): boolean {
  if (!folder) return false;
  return folder in usePendingWorkspacesStore.getState().settlingFolders;
}

// ── Archive/delete busy state ──────────────────────────────────────────────

/** Begin archive presentation in the click's batch. This is transient UI state;
 * only the engine's completed checkpoint can publish an archived Workspace.
 * With the row, Archived lists it at once, archived as of the click. */
export function beginWorkspaceArchive(workspaceId: string, workspace?: Workspace): void {
  usePendingWorkspacesStore.setState((state) => {
    const startedAt = Date.now();
    const archiveReverts = without(state.archiveReverts, workspaceId);
    return {
      archivingIds: { ...state.archivingIds, [workspaceId]: state.archivingIds[workspaceId] ?? startedAt },
      archiveIntents: { ...state.archiveIntents, [workspaceId]: startedAt },
      archivingRows: workspace
        ? { ...state.archivingRows, [workspaceId]: { ...workspace, archivedAt: startedAt } }
        : without(state.archivingRows, workspaceId),
      archiveReverts,
    };
  });
}

/** Unarchive before the archive finished: the row is live again at once. The
 * operation stays busy (archivingIds) until archive-actions settles it. */
export function revertWorkspaceArchivePresentation(workspaceId: string): void {
  usePendingWorkspacesStore.setState((state) => {
    if (!(workspaceId in state.archivingIds)) return state;
    return {
      archiveIntents: without(state.archiveIntents, workspaceId),
      archivingRows: without(state.archivingRows, workspaceId),
      archiveReverts: { ...state.archiveReverts, [workspaceId]: Date.now() },
    };
  });
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** Mark permanent deletion busy while retaining its visible row. */
export function markWorkspaceArchiving(workspaceId: string): void {
  usePendingWorkspacesStore.setState((state) => {
    const startedAt = Date.now();
    return {
      archivingIds: { ...state.archivingIds, [workspaceId]: startedAt },
    };
  });
}

/** Clear archive/delete busy state. Idempotent. */
export function clearWorkspaceArchiving(workspaceId: string): void {
  usePendingWorkspacesStore.setState((state) => {
    if (!(workspaceId in state.archivingIds)) return state;
    return {
      archivingIds: without(state.archivingIds, workspaceId),
      archiveIntents: without(state.archiveIntents, workspaceId),
      archivingRows: without(state.archivingRows, workspaceId),
      archiveReverts: without(state.archiveReverts, workspaceId),
    };
  });
}

/** Busy for archive or permanent delete. An archive the user already undid
 * shows nothing: the row reads as live while the operation settles. */
export function useWorkspaceArchiving(workspaceId: string): boolean {
  return usePendingWorkspacesStore(
    (state) => workspaceId in state.archivingIds && !(workspaceId in state.archiveReverts),
  );
}

const EMPTY_ARCHIVING_ROWS: readonly Workspace[] = [];

/** Rows whose archive is in flight, as Archived shows them. */
export function selectArchivingRows(state: Pick<PendingWorkspacesState, "archivingRows">): readonly Workspace[] {
  const rows = Object.values(state.archivingRows);
  return rows.length ? rows : EMPTY_ARCHIVING_ROWS;
}

/** The workspace as the user last asked for it: archived from the Archive
 * click on, before the engine or control plane confirms it. */
export function presentedWorkspace<T extends Workspace | null>(
  workspace: T,
  archivingRows: Readonly<Record<string, Workspace>> = usePendingWorkspacesStore.getState().archivingRows,
): T {
  if (!workspace) return workspace;
  const archiving = archivingRows[workspace.id];
  if (!archiving || workspace.archivedAt != null) return workspace;
  return { ...workspace, archivedAt: archiving.archivedAt } as T;
}

/** presentedWorkspace, subscribed. */
export function usePresentedWorkspace<T extends Workspace | null>(workspace: T): T {
  const archivingRows = usePendingWorkspacesStore((state) => state.archivingRows);
  return useMemo(() => presentedWorkspace(workspace, archivingRows), [workspace, archivingRows]);
}

export function isWorkspaceArchiving(workspaceId: string): boolean {
  return workspaceId in usePendingWorkspacesStore.getState().archivingIds;
}
