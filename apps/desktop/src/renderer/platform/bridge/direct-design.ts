import type { DesignLibraryAction } from "@zeros/protocol/cloud-design";
import type { DesignInspectionTarget } from "@zeros/protocol/cloud-design";
import type { DesignPlayback, BoardAction, BoardResult, DesignLiveInput } from "@zeros/protocol/cloud-design";
import { DesignReplySchema, DesignRequestSchema, type DesignLayerPatch, type DesignLayers, type DesignSource, type DesignResult, type DesignPreviewCatalog, type DesignPreviewImage, type DesignPreviewSize, type DesignSheetTarget } from "@zeros/protocol/cloud-design";
import type { CloudReadDialReply } from "../../../../shared/cloud-reads";
import { getActiveWorkspaceFolder, onActiveWorkspaceChange } from "../../state/active-workspace-folder";
import { canReadCloudWorkspace, cloudCatalogGeneration, cloudWorkspaceDocument, cloudWorkspaceOwnerGeneration,
  cloudWorkspaceStopVersion, isCloudWorkspaceLifecyclePending, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { recordCloudFileEdit } from "../../state/cloud-file-edit-activity";
import { nativeInvoke } from "../runtime";
import { cloudRepositoryLayout } from "./cloud-repository-routing";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "./cloud-workspace-key";

type SourceTarget = { repository: string; directory: string; directoryId: string; frameId: string };
type SourceOperation = { op: "design.source.read"; params: SourceTarget } |
  { op: "design.source.write"; params: SourceTarget & { expectedRevision: string; source: string } };

type LayerTarget = SourceTarget & { revision: string };
export interface LayerEdit {
  expectedRevision: string;
  nodeId: string;
  patch: DesignLayerPatch;
}
type BoardTarget = Omit<LayerTarget, "frameId"> & { pageId: string; action: BoardAction };
type LiveTarget = Omit<LayerTarget, "frameId"> & { pageId: string; itemId: string; url: string; input?: DesignLiveInput };
type PreviewOperation = { op: "design.library"; params: { repository: string; action: DesignLibraryAction } } | { op: "design.preview.live"; params: LiveTarget } | { op: "design.canvas.apply"; params: BoardTarget } | { op: "design.layers.read"; params: LayerTarget } |
  { op: "design.layers.apply"; params: LayerTarget & LayerEdit } | { op: "design.preview.catalog"; params: { repository: string } } |
  { op: "design.preview.sheet"; params: Omit<DesignSheetTarget, "workspaceId"> } |
  { op: "design.preview.render"; params: SourceTarget & { revision: string; inspect?: DesignInspectionTarget; playback?: DesignPlayback; maxDimension?: DesignPreviewSize; knownRevision?: string } };

/** The active cloud workspace where this account may use Design, whether or not its machine runs. */
function designWorkspace(folder: string, preview: boolean) {
  const target = parseCloudWorkspaceKey(folder);
  if (!target || target.relativePath || getActiveWorkspaceFolder() !== cloudWorkspaceKey(target)) return;
  const doc = cloudWorkspaceDocument(target);
  if (!doc || !canReadCloudWorkspace(doc) || !doc.capabilities.canWrite || doc.sharing?.readOnly) return;
  if (preview && (doc.capabilities.designPreview !== 1 || doc.sharing?.teamWriting ||
    (doc.sharing && doc.sharing.viewerRole !== "creator"))) return;
  return { target, doc };
}

function identity(folder: string, repository: string, preview = false) {
  const allowed = designWorkspace(folder, preview);
  if (!allowed) return;
  const { target, doc } = allowed;
  if (isCloudWorkspaceLifecyclePending(doc) || (doc.status !== "ready" && doc.status !== "busy")) return;
  const layout = cloudRepositoryLayout(target);
  if (layout ? !layout.repositories.some(entry => entry.repository === repository)
    : repository !== `${doc.repository.owner}/${doc.repository.name}`) return;
  return { workspaceId: target.workspaceId, revision: [cloudCatalogGeneration(), cloudWorkspaceOwnerGeneration(target),
    doc.generation.number, cloudWorkspaceStopVersion(target)].join("/") };
}

/** The owner and dial revision of a cloud checkout's Design socket (`cloud://<org>/<workspace>`, or a repository's
 * `…/<folder>`): the same as its other Design requests', so neither replaces the other's socket. */
export function cloudDesignOwner(key: string) {
  const target = cloudDesignRepository(key);
  return target ? identity(target.folder, target.repository, true) : undefined;
}

/** The workspace key and repository a cloud checkout's preview requests name: a repository's `…/<folder>` key, or the workspace's. */
export function cloudDesignRepository(key: string): { folder: string; repository: string } | undefined {
  const target = parseCloudWorkspaceKey(key);
  if (!target) return;
  const doc = cloudWorkspaceDocument(target);
  if (!doc) return;
  const layout = cloudRepositoryLayout(target);
  const repository = target.relativePath
    ? layout?.repositories.find(entry => entry.folder === target.relativePath)?.repository
    : layout ? undefined : `${doc.repository.owner}/${doc.repository.name}`;
  return repository ? { folder: cloudWorkspaceKey(target), repository } : undefined;
}

/** A Design folder as the workspace's agents name it. They run in the project folder, where each of several repositories has a folder of its own. */
export function cloudDesignAgentDirectory(workspace: string, repository: string | undefined, directory: string): string {
  const target = parseCloudWorkspaceKey(workspace);
  const folder = target && cloudRepositoryLayout(target)?.repositories.find(entry => entry.repository === repository)?.folder;
  return folder ? `${folder}/${directory}` : directory;
}

/** Whether a cloud workspace has the Design tab. It keeps the tab while its machine sleeps, starts or stops. */
export function cloudDesignVisible(folder: string): boolean {
  const allowed = designWorkspace(folder, true);
  return !!allowed && cloudRepositoryLayout(allowed.target)?.repositories.length !== 0;
}

/** Catalog-only: what the Design tab connects to while the machine runs. No connection, worker wake or grant on hover. */
export function cloudDesignTarget(folder: string) {
  const target = parseCloudWorkspaceKey(folder);
  if (!target || target.relativePath) return;
  const doc = cloudWorkspaceDocument(target);
  if (!doc) return;
  const repositories = cloudRepositoryLayout(target)?.repositories.map(entry => entry.repository)
    ?? [`${doc.repository.owner}/${doc.repository.name}`];
  const owner = repositories.length && identity(folder, repositories[0]!, true);
  if (!owner) return;
  return { repositories, key: JSON.stringify([folder, doc.ownerUserId, owner.revision, repositories]) };
}

export async function directDesignSource(folder: string, operation: SourceOperation, signal: AbortSignal): Promise<DesignSource> {
  const result = await directDesign(folder, operation, signal);
  if (!("source" in result)) throw new Error("Mismatched Design response.");
  return result;
}

export async function directDesignLive(folder: string, params: LiveTarget, signal: AbortSignal): Promise<DesignPreviewImage | undefined> {
  const result = await directDesign(folder, { op: "design.preview.live", params }, signal);
  if ((params.input?.kind === "close" || params.input?.kind === "next") && "unchanged" in result) return;
  if (!("png" in result)) throw new Error("Mismatched Design response.");
  return result;
}

export async function directDesignLibrary(folder: string, repository: string, action: DesignLibraryAction, signal: AbortSignal) {
  const result = await directDesign(folder, { op: "design.library", params: { repository, action } }, signal);
  if (!("directoryId" in result)) throw new Error("Mismatched Design directory.");
  return result;
}

export async function directDesignInspection(folder: string, params: LayerTarget & { inspect: DesignInspectionTarget }, signal: AbortSignal) {
  const result = await directDesign(folder, { op: "design.preview.render", params }, signal);
  if (!("png" in result) || !result.inspection) throw new Error("Mismatched inspection response.");
  return result;
}

export async function directDesignPlayback(folder: string, params: LayerTarget & { playback: DesignPlayback }, signal: AbortSignal) {
  const result = await directDesign(folder, { op: "design.preview.render", params }, signal);
  if ("unchanged" in result && params.playback.kind !== "start") return;
  if (!("png" in result)) throw new Error("Mismatched playback response.");
  return result;
}

export async function directDesignBoard(folder: string, params: BoardTarget, signal: AbortSignal): Promise<BoardResult> {
  const result = await directDesign(folder, { op: "design.canvas.apply", params }, signal);
  if (!("canvasRevision" in result)) throw new Error("Mismatched Design response.");
  return result;
}

export async function directDesignLayers(folder: string, target: LayerTarget, signal: AbortSignal, edit?: LayerEdit): Promise<DesignLayers> {
  const result = await directDesign(folder, edit
    ? { op: "design.layers.apply", params: { ...target, ...edit } }
    : { op: "design.layers.read", params: target }, signal);
  if (!("layers" in result && "revision" in result && Array.isArray(result.layers))) throw new Error("Mismatched Design layers.");
  return result;
}

export async function directDesignCatalog(folder: string, repository: string, signal: AbortSignal): Promise<DesignPreviewCatalog> {
  const result = await directDesign(folder, { op: "design.preview.catalog", params: { repository } }, signal);
  if (!("directories" in result)) throw new Error("Mismatched Design catalog.");
  return result;
}

export async function directDesignSheet(folder: string, params: Omit<DesignSheetTarget, "workspaceId">, signal: AbortSignal) {
  const result = await directDesign(folder, { op: "design.preview.sheet", params }, signal);
  if (!("tiles" in result)) throw new Error("Mismatched Design sheet.");
  return result;
}

export async function directDesignPicture(folder: string, params: SourceTarget & { revision: string; maxDimension?: DesignPreviewSize },
  signal: AbortSignal, knownRevision?: string) {
  const result = await directDesign(folder, { op: "design.preview.render",
    params: { ...params, ...(knownRevision ? { knownRevision } : {}) } }, signal);
  if ("png" in result || ("unchanged" in result && knownRevision === result.revision)) return result;
  throw new Error("Mismatched Design image.");
}

export async function directDesignPreview(folder: string, params: SourceTarget & { revision: string }, signal: AbortSignal,
  known?: DesignPreviewImage): Promise<DesignPreviewImage> {
  const result = await directDesignPicture(folder, params, signal, known?.revision);
  if ("unchanged" in result && known?.revision === result.revision) return known;
  if (!("png" in result)) throw new Error("Mismatched Design image.");
  return result;
}

/** A preview request that changes the checkout reports as an edit, as the engine's do (direct-design-engine's DESIGN_EDITS). */
function isPreviewEdit(operation: SourceOperation | PreviewOperation): boolean {
  if (operation.op === "design.library") return operation.params.action.kind !== "styles";
  return operation.op === "design.source.write" || operation.op === "design.layers.apply" || operation.op === "design.canvas.apply";
}

/** Explicit calls only. Never wake a VM, sync files to the desktop or retry a write over another transport. */
async function directDesign(folder: string, operation: SourceOperation | PreviewOperation, signal: AbortSignal): Promise<DesignResult> {
  const preview = !operation.op.startsWith("design.source.");
  const owner = identity(folder, operation.params.repository, preview);
  if (!owner) throw new Error("Design unavailable for this workspace.");
  const { workspaceId } = owner;
  const id = crypto.randomUUID();
  const frame = DesignRequestSchema.parse({ type: "WORKSPACE_REQUEST", id, op: operation.op, params: { ...operation.params, workspaceId } });
  const controller = new AbortController();
  const abort = () => controller.abort();
  const check = () => { if (signal.aborted || identity(folder, operation.params.repository, preview)?.revision !== owner.revision) abort(); };
  signal.addEventListener("abort", abort, { once: true });
  const offWorkspace = onActiveWorkspaceChange(abort);
  const offCatalog = subscribeCloudWorkspaces(check);
  let sent = false;
  const cancelled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => {
      if (sent) void nativeInvoke("cloud_design_cancel", { workspaceId, id }).catch(() => {});
      reject(new DOMException("Design request cancelled.", "AbortError"));
    }, { once: true });
  });
  try {
    if (signal.aborted) throw new DOMException("Design request cancelled.", "AbortError");
    const dial = await Promise.race([nativeInvoke<CloudReadDialReply>("cloud_design_dial", owner), cancelled]);
    check();
    controller.signal.throwIfAborted();
    if (!dial.open) throw new Error("Direct Design connection unavailable.");
    if (isPreviewEdit(operation)) void recordCloudFileEdit(cloudWorkspaceKey(parseCloudWorkspaceKey(folder)!));
    sent = true;
    const reply = DesignReplySchema.parse(await Promise.race([nativeInvoke("cloud_design_request", { instanceId: dial.instanceId, frame }), cancelled]));
    check();
    controller.signal.throwIfAborted();
    if (reply.requestId !== id) throw new Error("Mismatched Design response.");
    if (reply.type === "WORKSPACE_ERROR") throw Object.assign(new Error("Design request failed."), { code: reply.code });
    return reply.result;
  } finally {
    offWorkspace();
    offCatalog();
    signal.removeEventListener("abort", abort);
  }
}
