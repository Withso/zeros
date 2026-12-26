import fs from "node:fs";
import nodePath from "node:path";
import type { DesignToolInput } from "@zeros/design-runtime/agent-tools";
import { DESIGN_PREVIEW_JOB_TIMEOUT_MS } from "@zeros/protocol/design-capture";
import type { DesignCatalogOwner, DesignCatalogRead } from "@zeros/protocol/design-catalog";
import { checkDesign } from "@zeros/design-engine/agent-check";
import { lookAtDesign } from "@zeros/design-engine/agent-look";
import { pictureOfDesign } from "@zeros/design-engine/agent-picture";
import { designAgentPlace } from "@zeros/design-engine/agent-target";
import { DesignCatalogError, DesignCatalogReader, type DesignCatalogAdmission } from "@zeros/design-engine/catalog";
import { inspectDesignCatalog, readDesignCatalogMetadata } from "@zeros/design-engine/catalog-storage";
import { noteDesignSnapshotDirectory } from "@zeros/design-engine/change-poller";
import { assertDesignCheckoutReadable, readDesignCheckoutStatus } from "@zeros/design-engine/checkout-status";
import { openableDesignDirectories, resolveDesignDirectoryPointerState, validateDesignDirectoryPointerTarget } from "@zeros/design-engine/directory";
import { DEFAULT_DESIGN_DIRECTORY_NAME, withDesignDirectoryNameLease } from "@zeros/design-engine/directory-registry";
import { designDirectoryNameFor, readDesignMutationSnapshot, readDesignNavigationSnapshot, readDesignWorkspaceSnapshot,
  type DesignWorkspaceSnapshot } from "@zeros/design-engine/document";
import { withDesignWorkspaceMutation } from "@zeros/design-engine/document-write-lock";
import { GitError } from "@zeros/design-engine/git-errors";
import { withWorkspaceGitMutation } from "@zeros/design-engine/host/git-mutation-lock";
import { opSettingsPreviewWrite, opSettingsResolveWithOverride, opSettingsWrite } from "@zeros/design-engine/host/settings-ops";
import { optStr, reqStr } from "@zeros/design-engine/host/workspace-params";
import { initializeWorkspaceDesign } from "@zeros/design-engine/initialize";
import { designDirectoryEntry, designDirectoryFromSettings, designDocumentMetadataPath, rememberDesignDirectories } from "@zeros/design-engine/metadata";
import { designRendererNegotiatedAll, designReplyCarriesFrames, designReplyForOlderRenderer, takeDesignNegotiation } from "@zeros/design-engine/options-shows-compat";
import { designPagesMigrationGeneration } from "@zeros/design-engine/pages-migration";
import { DesignPreviewJobs } from "@zeros/design-engine/preview-jobs";
import { readDesignProtocolResource, type DesignProtocolResource, type DesignProtocolResourceInput } from "@zeros/design-engine/protocol-resource";
import { handleDesignWorkspaceRoute, isDesignWorkspaceRoute, type DesignReadWorkspace, type DesignWorkspaceRouteHost } from "@zeros/design-engine/routes";
import { designSnapshotReadEpoch, fenceDesignSnapshotReads } from "@zeros/design-engine/snapshot-epoch";
import { configureDesignFonts } from "@zeros/design-engine/style-fonts";
import { MAX_DESIGN_HISTORY_WORKSPACES, pruneWorkspaceDesignFrameHistory, pruneWorkspaceDesignHistory, renameWorkspaceDesignHistory,
  type DesignDirectoryRename, type WorkspaceDesignHistoryEntry, type WorkspaceDesignHistoryState } from "@zeros/design-engine/workspace-history";
import type { Workspace } from "@zeros/design-engine/host/git";
import { getWorkspaceById } from "@zeros/design-engine/host/git";
import { DESIGN_DOCUMENT_MUTATIONS, GIT_MUTATIONS } from "./checkouts";
import { designCheckouts, designHost } from "./host-state";
import { DesignPictures, type DesignPictureHost } from "./pictures";

type Snapshot = DesignWorkspaceSnapshot & { protocolCapability: string | null };
interface HandleOptions { designReplyShaped?: boolean; gitMutationAdmitted?: boolean; designDirectoryResolved?: boolean }

/** The directory menu's switch on a cloud checkout (see activateDirectory). */
export const DESIGN_DIRECTORY_ACTIVATE_OP = "design.directory.activate";

/** Desktop-only lifecycle: Settings owns registration, adoption and folder changes for a repository. */
const SETTINGS_LIFECYCLE = new Set(["design.previewExistingDirectory", "design.adoptDirectory", "design.removeDirectory", "design.renameDirectory"]);

/** One socket carries every reply in order, so an edit's answer waits behind the pictures already on their way: at
 * 10 Mbit/s for less than a second. */
const PICTURE_REPLY_BYTES = 1024 * 1024;

export interface DesignEngineOptions {
  /** The per-connection capability the desktop's `zeros-design://` resources carry, or null for srcDoc frames. */
  protocolCapability?(workspaceId: string): string | null;
  /** This VM's browser; without one the engine draws no pictures. */
  pictures?: DesignPictureHost;
  /** Whether pictures wait for this machine's memory. */
  underPressure?(): boolean;
  /** A Google font arrived after a canvas was answered with its fallback. */
  fontsReady?(): void;
}

/** A picture job's deadline is written by the desktop's clock, and this machine's may be minutes apart: the job gets the same time by this one. */
function onThisClock(params: Record<string, unknown>): Record<string, unknown> {
  return typeof params.deadline === "number" ? { ...params, deadline: Date.now() + DESIGN_PREVIEW_JOB_TIMEOUT_MS } : params;
}

/**
 * The desktop engine's Design request handling for this VM's checkouts: the
 * same routes, snapshot flights, directory leases and workspace history as
 * WorkspaceService's Design host, with the desktop's Local semantics
 * (`remote: false`, host resources on this machine). Keep the two in step.
 */
export class DesignEngine {
  private readonly catalogReader = new DesignCatalogReader();
  private readonly previewJobs = new DesignPreviewJobs();
  /** Concurrent siblings and a safe retry share one cold parse/lint/render pass; only in-flight work is retained. */
  private readonly snapshotFlights = new Map<string, Promise<Snapshot>>();
  private readonly snapshotRequestFlights = new Map<string, Promise<Snapshot>>();
  /** A read started after a fence never joins an older flight (see design/snapshot-epoch.ts). */
  private readonly flightEpochs = new WeakMap<Promise<unknown>, string>();
  private readonly history = new Map<string, WorkspaceDesignHistoryState>();
  private readonly historyLayouts = new WeakMap<WorkspaceDesignHistoryState, { directory: string; generation: string | null }>();
  private readonly routeHost: DesignWorkspaceRouteHost;
  private readonly pictures?: DesignPictures;

  constructor(private readonly options: DesignEngineOptions = {}) {
    this.pictures = options.pictures && new DesignPictures(options.pictures, options.underPressure);
    configureDesignFonts({
      onReady: roots => {
        for (const root of roots) fenceDesignSnapshotReads(root);
        options.fontsReady?.();
      },
    });
    this.routeHost = {
      readDesignNavigation: (workspaceId, _remote, hostLocalResources, navigation) =>
        this.withDesignReadWorkspace(workspaceId, async ({ workspace, root, designDirectory }) => {
          try {
            const read = await readDesignNavigationSnapshot(root, undefined, { pageHashes: navigation?.pageHashes === true });
            noteDesignSnapshotDirectory(root, designDirectory);
            return {
              ...read,
              owner: this.owner(workspace, read.directoryId),
              // Named by its key, as every other snapshot: the canvas never shows an answer that names another checkout.
              snapshot: { ...read.snapshot, directoryId: read.directoryId, directory: designDirectory,
                lint: { ...read.snapshot.lint, workspacePath: workspace.id },
                protocolCapability: hostLocalResources ? this.capability(workspace) : null },
            };
          } catch (error) {
            if (error instanceof DesignCatalogError) return { unavailable: error.reason };
            throw error;
          }
        }),
      previewJobs: this.previewJobs,
      thumbnailReplyBytes: PICTURE_REPLY_BYTES,
      readDesignCatalog: (input, _remote, admission) => this.readDesignCatalog(input, admission),
      resolveDesignWorkspace: workspaceId => this.resolveDesignWorkspace(workspaceId),
      resolveReadCwd: workspaceId => this.resolveReadCwd(workspaceId),
      withDesignReadWorkspace: (workspaceId, _remote, read) => this.withDesignReadWorkspace(workspaceId, read),
      designHistoryState: (workspacePath, create) => this.designHistoryState(workspacePath, create),
      recordDesignHistory: (workspacePath, entry) => this.recordDesignHistory(workspacePath, entry),
      pruneDesignHistoryFrames: (workspacePath, frames, folder) => this.pruneDesignHistoryFrames(workspacePath, frames, folder),
      readDesignSnapshot: (workspace, _remote, snapshot) => this.readDesignSnapshot(workspace, snapshot),
      readDesignSnapshotRequest: (workspaceId, _remote, hostLocalResources, includeComponentIdentity) =>
        this.readDesignSnapshotRequest(workspaceId, hostLocalResources, includeComponentIdentity),
      withDesignDirectoryChange: async (workspaceId, run) => {
        const workspace = this.resolveDesignWorkspaceRecord(workspaceId);
        await assertDesignCheckoutReadable(workspace.path);
        return withDesignWorkspaceMutation(workspace.path, () => run(workspace));
      },
      designAgentsAtWork: () => designHost().agentsAtWork?.() ?? false,
      renameDesignHistory: (workspacePath, rename) => this.renameDesignHistory(workspacePath, rename),
    };
  }

  /** One Design request, in the order WorkspaceService.handle applies: reply shaping, the checkout's Git lane, the directory lease, then the route. */
  async handle(op: string, params: Record<string, unknown>, admission: DesignCatalogAdmission, options: HandleOptions = {}): Promise<unknown> {
    if (designReplyCarriesFrames(op) && !options.designReplyShaped) {
      const request = takeDesignNegotiation(params);
      const result = await this.handle(op, request.params, admission, { ...options, designReplyShaped: true });
      return designRendererNegotiatedAll(request.negotiated) ? result : designReplyForOlderRenderer(result, request.negotiated);
    }
    if (SETTINGS_LIFECYCLE.has(op))
      throw new GitError({ code: "REMOTE_RESTRICTED", message: "Design folders are managed in a Local workspace's repository settings." });
    if (!options.gitMutationAdmitted && GIT_MUTATIONS.has(op)) {
      const workspacePath = this.resolveReadCwd(reqStr(params, "workspaceId"));
      return withWorkspaceGitMutation(workspacePath, () => this.handle(op, params, admission, { ...options, gitMutationAdmitted: true }));
    }
    if (!options.designDirectoryResolved && DESIGN_DOCUMENT_MUTATIONS.has(op))
      return this.withDesignReadWorkspace(reqStr(params, "workspaceId"), () =>
        this.handle(op, params, admission, { ...options, designDirectoryResolved: true }));
    if (options.designDirectoryResolved && DESIGN_DOCUMENT_MUTATIONS.has(op) && typeof params.directoryId === "string") {
      const workspace = this.resolveDesignWorkspaceRecord(reqStr(params, "workspaceId"));
      if (designDirectoryEntry(workspace.path, designDirectoryNameFor(workspace.path))?.id !== params.directoryId)
        throw new GitError({ code: "VALIDATION_FAILED", message: "The active Design directory changed. Refresh before editing." });
    }
    if (isDesignWorkspaceRoute(op)) {
      await this.pictures?.prepare(op);
      return handleDesignWorkspaceRoute(this.routeHost, op, onThisClock(params), { remote: false, hostLocalResources: true, catalogAdmission: admission, previewAdmission: admission });
    }
    if (op === "design.status") return readDesignCheckoutStatus(this.resolveDesignWorkspaceRecord(reqStr(params, "workspaceId")).path);
    if (op === DESIGN_DIRECTORY_ACTIVATE_OP) return this.activateDirectory(params);
    if (op === "design.initialize") {
      const workspace = this.resolveDesignWorkspaceRecord(reqStr(params, "workspaceId"));
      await assertDesignCheckoutReadable(workspace.path);
      return withDesignWorkspaceMutation(workspace.path, () =>
        initializeWorkspaceDesign(workspace, async () => ({ snapshot: await this.readDesignSnapshot(workspace, { hostLocalResources: true }) })));
    }
    throw new GitError({ code: "VALIDATION_FAILED", message: "Unknown Design operation." });
  }

  /** `design_look` for an agent of this workspace: its files and its browser are both on this machine. */
  async look(input: DesignToolInput<"design_look">, workingFolder: string, signal?: AbortSignal): Promise<string> {
    // Without a browser the list still stands, only without sizes.
    await this.pictures?.prepare("design.look").catch(() => {});
    return lookAtDesign(input, designAgentPlace(workingFolder, designCheckouts()), signal);
  }

  /** `design_picture` for an agent of this workspace. */
  async picture(input: DesignToolInput<"design_picture">, workingFolder: string, signal?: AbortSignal): ReturnType<typeof pictureOfDesign> {
    // The tool itself says that there is no browser.
    await this.pictures?.prepare("design.picture").catch(() => {});
    return pictureOfDesign(input, designAgentPlace(workingFolder, designCheckouts()), signal);
  }

  /** `design_check` for an agent of this workspace. */
  async check(input: DesignToolInput<"design_check">, workingFolder: string, signal?: AbortSignal): ReturnType<typeof checkDesign> {
    // Without a browser the sources are still checked.
    await this.pictures?.prepare("design.check").catch(() => {});
    return checkDesign(input, designAgentPlace(workingFolder, designCheckouts()), signal);
  }

  /** The directory menu's switch. A Local checkout's personal pointer is a settings.write; this VM keeps that pointer
   * in its own private settings, so the menu sends this instead. Same target validation, in the document's edit lane. */
  private async activateDirectory(params: Record<string, unknown>): Promise<{ directory: string }> {
    const workspace = this.resolveDesignWorkspaceRecord(reqStr(params, "workspaceId"));
    const directoryId = optStr(params, "directoryId");
    const patch = { design: directoryId ? { directory_id: directoryId, directory: null } : { directory: reqStr(params, "directory"), directory_id: null } };
    const next = () => designDirectoryFromSettings(workspace.path, opSettingsResolveWithOverride(workspace.path, workspace.repoRoot,
      opSettingsPreviewWrite("workspace-local", patch, workspace.path)).effective) ?? DEFAULT_DESIGN_DIRECTORY_NAME;
    await assertDesignCheckoutReadable(workspace.path);
    return withDesignWorkspaceMutation(workspace.path, async () => {
      const directory = await validateDesignDirectoryPointerTarget(workspace.path, next());
      opSettingsWrite("workspace-local", patch, workspace.path);
      // A snapshot read already in flight belongs to the previous directory.
      fenceDesignSnapshotReads(workspace.path);
      return { directory };
    });
  }

  /** The `zeros-design://` resource a frame or asset URL names, after its capability was checked. */
  async readResource(workspaceId: string, input: DesignProtocolResourceInput): Promise<DesignProtocolResource | null> {
    try {
      return await this.withDesignReadWorkspace(workspaceId, ({ root }) => readDesignProtocolResource(root, input));
    } catch (error) {
      if (error instanceof GitError && (error.code === "WORKSPACE_NOT_FOUND" || error.code === "VALIDATION_FAILED")) return null;
      throw error;
    }
  }

  /** A desktop connection ended: its catalog and preview work stops. */
  retire(connectionId: string): void {
    this.catalogReader.retire(connectionId);
    this.previewJobs.retire(connectionId);
  }

  async stop(): Promise<void> {
    configureDesignFonts({ onReady: null });
    await this.previewJobs.stop();
    await this.pictures?.stop();
  }

  private owner(workspace: Workspace, directoryId: string): DesignCatalogOwner {
    return { workspaceId: workspace.id, directoryId, organizationId: workspace.organizationId ?? null, placement: "cloud" };
  }

  private capability(workspace: Workspace): string | null {
    return this.options.protocolCapability?.(workspace.id) ?? null;
  }

  private resolveReadCwd(workspaceId: string): string {
    const workspace = getWorkspaceById(workspaceId);
    if (!workspace) throw new GitError({ code: "WORKSPACE_NOT_FOUND", message: "This request belongs to another workspace." });
    return workspace.path;
  }

  private resolveDesignWorkspaceRecord(workspaceId: string): Workspace {
    const workspace = getWorkspaceById(workspaceId);
    if (!workspace) throw new GitError({ code: "VALIDATION_FAILED", message: "This workspace does not have an initialized design document." });
    return workspace;
  }

  private resolveDesignWorkspace(workspaceId: string): Workspace {
    const workspace = this.resolveDesignWorkspaceRecord(workspaceId);
    if (!fs.existsSync(nodePath.join(workspace.path, ...designDirectoryNameFor(workspace.path).split("/"))))
      throw new GitError({ code: "VALIDATION_FAILED", message: "This workspace does not have an initialized Design document.",
        remediation: "Open the Design tab and create or select a Design directory." });
    return workspace;
  }

  /** Reads never heal authored files; the selected live document wins over discovery, as in a Local workspace. */
  private async withDesignReadWorkspace<T>(workspaceId: string, read: (target: DesignReadWorkspace) => Promise<T>): Promise<T> {
    const workspace = this.resolveDesignWorkspaceRecord(workspaceId);
    await assertDesignCheckoutReadable(workspace.path);
    const pointer = await resolveDesignDirectoryPointerState({ repoRoot: workspace.repoRoot, workspacePath: workspace.path });
    if (!pointer.valid) throw new GitError({ code: "VALIDATION_FAILED", message: "The configured Design directory is not a safe repo-relative path." });
    const registered = designDirectoryNameFor(workspace.path);
    const live = (directory: string) => fs.existsSync(designDocumentMetadataPath(workspace.path, directory));
    const selected = pointer.configured && live(pointer.directory) ? pointer.directory : live(registered) ? registered : null;
    const discovered = selected ? [] : await openableDesignDirectories(workspace.path);
    const designDirectory = selected ?? (discovered.length === 1 ? discovered[0]! : null);
    if (!designDirectory) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: discovered.length > 1 ? "Several Design documents exist and no active Design directory is selected."
          : "This workspace does not have an initialized design document.",
        ...(discovered.length > 1 ? { remediation: "Choose the active Design directory in repository settings." } : {}),
      });
    }
    if (!fs.existsSync(nodePath.join(workspace.path, ...designDirectory.split("/"))))
      throw new GitError({ code: "VALIDATION_FAILED", message: "This workspace does not have a readable Design document.",
        remediation: "Restore or initialize the active Design document." });
    rememberDesignDirectories(workspace.path);
    return withDesignDirectoryNameLease(workspace.path, designDirectory, () =>
      read({ workspace, root: workspace.path, writeBack: false, designDirectory }));
  }

  private async readDesignSnapshot(workspace: Workspace, options: {
    root?: string; writeBack?: boolean; designDirectory?: string; hostLocalResources?: boolean; fresh?: boolean;
    affectedFrames?: string[]; knownPages?: Parameters<typeof readDesignMutationSnapshot>[2]; insideMutation?: boolean; includeComponentIdentity?: boolean;
  } = {}): Promise<Snapshot> {
    const root = options.root ?? workspace.path;
    const writeBack = options.writeBack ?? false;
    const designDirectory = options.designDirectory ?? designDirectoryNameFor(workspace.path);
    const hostLocalResources = options.hostLocalResources ?? true;
    const key = `${workspace.id}\0${nodePath.resolve(root)}\0${writeBack ? "write" : "read"}\0${designDirectory}\0${hostLocalResources ? "host-resources" : "bridge-resources"}${
      options.includeComponentIdentity ? "\0component-identity" : ""}${options.affectedFrames ? `\0${JSON.stringify([options.affectedFrames, options.knownPages ?? null])}` : ""}`;
    const epoch = designSnapshotReadEpoch(root);
    const current = this.snapshotFlights.get(key);
    if (current && !options.fresh && this.joins(current, epoch)) return current;
    const request = (async () => {
      const snapshot = options.affectedFrames && hostLocalResources
        ? await readDesignMutationSnapshot(root, options.affectedFrames, options.knownPages, { insideMutation: options.insideMutation, includeComponentIdentity: options.includeComponentIdentity })
        : await readDesignWorkspaceSnapshot(root, { writeBack, includeComponentIdentity: options.includeComponentIdentity });
      noteDesignSnapshotDirectory(root, designDirectory);
      return {
        ...snapshot,
        directoryId: designDirectoryEntry(root, designDirectory)?.id,
        directory: designDirectory,
        // The desktop names this checkout by its workspace key; the canvas compares it with its own.
        lint: { ...snapshot.lint, workspacePath: workspace.id },
        protocolCapability: hostLocalResources ? this.capability(workspace) : null,
      };
    })();
    this.flightEpochs.set(request, epoch);
    this.snapshotFlights.set(key, request);
    try {
      return await request;
    } finally {
      if (Object.is(this.snapshotFlights.get(key), request)) this.snapshotFlights.delete(key);
    }
  }

  private joins(flight: Promise<unknown>, epoch: string): boolean {
    const started = this.flightEpochs.get(flight);
    return started === undefined || started === epoch;
  }

  private async readDesignSnapshotRequest(workspaceId: string, hostLocalResources: boolean, includeComponentIdentity = false): Promise<Snapshot> {
    const workspace = this.resolveDesignWorkspaceRecord(workspaceId);
    const key = `${workspace.id}\0${nodePath.resolve(workspace.path)}\0read\0${designDirectoryNameFor(workspace.path)}\0${
      hostLocalResources ? "host-resources" : "bridge-resources"}${includeComponentIdentity ? "\0component-identity" : ""}`;
    const epoch = designSnapshotReadEpoch(workspace.path);
    const current = this.snapshotRequestFlights.get(key);
    if (current && this.joins(current, epoch)) return current;
    const request = this.withDesignReadWorkspace(workspaceId, ({ workspace: target, root, writeBack, designDirectory }) =>
      this.readDesignSnapshot(target, { root, writeBack, designDirectory, hostLocalResources, includeComponentIdentity }));
    this.flightEpochs.set(request, epoch);
    this.snapshotRequestFlights.set(key, request);
    try {
      return await request;
    } finally {
      if (Object.is(this.snapshotRequestFlights.get(key), request)) this.snapshotRequestFlights.delete(key);
    }
  }

  private readDesignCatalog(input: DesignCatalogRead, admission: DesignCatalogAdmission) {
    return this.catalogReader.read(input, admission, {
      open: () => this.withDesignReadWorkspace(input.workspaceId, async ({ workspace, root, designDirectory }) => {
        const metadata = await readDesignCatalogMetadata(root, designDirectory);
        if (metadata.directoryId !== input.directoryId) throw new DesignCatalogError("stale");
        return { ...metadata, owner: this.owner(workspace, input.directoryId) };
      }),
      validate: snapshot => this.withDesignReadWorkspace(input.workspaceId, async ({ workspace, root, designDirectory }) => {
        const current = inspectDesignCatalog(root, designDirectory);
        return current.layout.manifest.id === input.directoryId && current.binding === snapshot.binding &&
          current.revision === snapshot.revision && JSON.stringify(this.owner(workspace, input.directoryId)) === JSON.stringify(snapshot.owner);
      }),
    });
  }

  /** One bounded workspace-wide undo layer above DesignApi's per-frame stacks, as WorkspaceService keeps. */
  private designHistoryState(workspacePath: string, create = false): WorkspaceDesignHistoryState | undefined {
    const key = nodePath.resolve(workspacePath);
    let state = this.history.get(key);
    const directory = designDirectoryNameFor(workspacePath);
    const generation = designPagesMigrationGeneration(workspacePath, directory);
    const layout = state && this.historyLayouts.get(state);
    if (state && layout && (layout.directory !== directory || layout.generation !== generation)) {
      state.undo = [];
      state.redo = [];
      state.bytes = 0;
    }
    if (!state && create) {
      state = { undo: [], redo: [], bytes: 0 };
      this.history.set(key, state);
    } else if (state) {
      this.history.delete(key);
      this.history.set(key, state);
    }
    if (state) this.historyLayouts.set(state, { directory, generation });
    while (this.history.size > MAX_DESIGN_HISTORY_WORKSPACES) {
      const oldest = this.history.keys().next().value as string | undefined;
      if (!oldest || oldest === key) break;
      this.history.delete(oldest);
    }
    return state;
  }

  private recordDesignHistory(workspacePath: string, entry: WorkspaceDesignHistoryEntry): void {
    const state = this.designHistoryState(workspacePath, true)!;
    for (const redo of state.redo) state.bytes -= redo.bytes;
    state.redo = [];
    const previous = state.undo.at(-1);
    if (entry.kind === "document" && entry.coalesceKey && previous?.kind === "document" && previous.frame === entry.frame &&
        previous.coalesceKey === entry.coalesceKey && entry.createdAt >= previous.createdAt && entry.createdAt - previous.createdAt <= 750) {
      previous.createdAt = entry.createdAt;
      return;
    }
    state.undo.push(entry);
    state.bytes += entry.bytes;
    pruneWorkspaceDesignHistory(state);
  }

  private renameDesignHistory(workspacePath: string, rename: DesignDirectoryRename): void {
    const state = this.history.get(nodePath.resolve(workspacePath));
    if (!state) return;
    renameWorkspaceDesignHistory(state, rename);
    const layout = this.historyLayouts.get(state);
    if (layout?.directory === rename.from && layout.generation === rename.generation)
      this.historyLayouts.set(state, { directory: rename.to, generation: designPagesMigrationGeneration(workspacePath, rename.to) });
  }

  private pruneDesignHistoryFrames(workspacePath: string, frames: readonly string[], folder?: string): void {
    const root = nodePath.resolve(workspacePath);
    const directory = designDirectoryNameFor(workspacePath);
    const files = new Set(frames);
    for (const [key, state] of this.history)
      if (key === root && this.historyLayouts.get(state)?.directory === directory) pruneWorkspaceDesignFrameHistory(state, files, folder);
  }
}
