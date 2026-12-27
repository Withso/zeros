import { resetCloudPrDirect } from "../platform/cloud-pr-direct";
import type { CloudWorkspaceDetailReason } from "../../../shared/cloud-request-census";
import type { WorkspaceAddress } from "@zeros/protocol/local-orchestration";
import { clearChatSenders } from "../platform/chat-senders";
import type { Workspace, WorkspaceRepository } from "../platform/git";
import { publishCloudRepositoryLayouts, type CloudRepositoryLayout } from "../platform/bridge/cloud-repository-routing";
import { combinedPullRequest } from "./workspace-repositories";
import { publishCloudGithubPrCapabilities } from "../platform/cloud-github-pr-capability";
import {
  CloudWorkspaceDocumentSchema,
  changeCloudWorkspaceLifecycle,
  getCloudWorkspaceDocument,
  getCloudWorkspaceDocumentByNumber,
  listCloudWorkspaceCatalogSnapshot,
  type CloudWorkspaceCatalogSnapshot,
  type CloudWorkspaceDocument,
} from "../platform/cloud-workspaces";
import {
  cloudWorkspaceKey,
  parseCloudWorkspaceKey,
  type CloudWorkspaceTarget,
} from "../platform/bridge/cloud-workspace-key";
import { KeyedAsyncCache } from "../shared/lib/keyed-async-cache";
import { forgetViewedWorkspaces } from "../shell/workbench/tabs/use-viewed-files";
import { forgetLastRunActions } from "../shell/terminal/last-run-action";
import { useTerminalPanelLayoutStore } from "../shell/terminal/terminal-panel-layout";
import { ControlPlaneError } from "../features/team/control-plane";
import { registerSharingRoleLookup, subscribeWorkspaceReadOnly } from "../platform/team-sharing-registry";
import type { Project } from "./projects-store";
import { clearCloudComposerPrs } from "./read-caches";
import { forgetSidebarRepositoryFilter, sidebarRepositoryFilterOwner } from "./sidebar-list-preferences";
import { CATALOG_SETTLED_FALLBACK_MS, catalogHintsTrusted, catalogTrustEpoch, subscribeCatalogTrust } from "./cloud-catalog-events";

export const cloudWorkspaceDetails =
  new KeyedAsyncCache<CloudWorkspaceDocument>(128);
let documents: readonly CloudWorkspaceDocument[] = [];
let rows: readonly Workspace[] = [];
let projects: readonly Project[] = [];
let ownerByKey = new Map<string, Project>();
let repositoryFilterOwners = new Map<string, string>();
// Catalog placeholders lack worker branch/status/PR metadata. Keep provenance
// on immutable rows so attaching for the first time cannot invent activity.
const catalogOnlyRows = new WeakSet<Workspace>();
export const isCloudWorkspaceCatalogOnlyRow = (row: Workspace): boolean => catalogOnlyRows.has(row);
let epoch = 0;
let catalogConfirmed = false;
export const cloudCatalogGeneration = () => epoch;
export const cloudWorkspaceCatalogConfirmed = () => catalogConfirmed;
/** The organizations whose list this account has read, whether the last read failed, and whether this app reads lists at
 * all. Nobody waits for a list that couldn't be read. */
const listedOrganizations = new Set<string>();
let listsFailed = false;
let readsLists = true;
const listedListeners = new Set<() => void>();
export const cloudWorkspacesListed = (organizationId: string) => !readsLists || listsFailed || listedOrganizations.has(organizationId);
export const subscribeCloudWorkspacesListed = (listener: () => void) => {
  listedListeners.add(listener);
  return () => { listedListeners.delete(listener); };
};
export function setCloudWorkspaceListsRead(on: boolean): void {
  if (readsLists === on) return;
  readsLists = on;
  announceListed();
}
export function setCloudWorkspaceListsFailed(failed: boolean): void {
  if (listsFailed === failed) return;
  listsFailed = failed;
  announceListed();
}
const announceListed = () => { for (const listener of listedListeners) listener(); };
/** A generation is a compute target, not wake ownership: replacement and
 * rollback may both retarget an authorized intent during server progress. */
export const isCloudWorkspaceLifecyclePending = (doc: Pick<CloudWorkspaceDocument, "status" | "error"> | undefined) =>
  !!doc && !doc.error && ["stopping", "waking", "provisioning", "setting_up"].includes(doc.status);
let inflight: Promise<CloudWorkspaceCatalogSnapshot | null> | null = null;
let inflightScope: string | undefined;
let catalogReadGeneration = 0;
// Read provenance follows the published object without retaining removed owners.
const detailCatalogGenerations = new WeakMap<CloudWorkspaceDocument, number>();
const detailReads = new Map<string, Promise<CloudWorkspaceDocument>>();
// Tokens live only with catalog owners or pending detail reads. Removing the
// token is an exact-owner tombstone: an old read cannot match absence, nor a
// newly allocated token if that owner later becomes readable again.
const detailOwnerGenerations = new Map<string, number>();
let nextDetailOwnerGeneration = 0;
/** Removal retires the owner even if the same workspace becomes visible again.
 * Catalog-only owners need a token before their first detail read or wake. */
export function cloudWorkspaceOwnerGeneration(target: CloudWorkspaceTarget): number | undefined {
  if (!canReadCloudWorkspace(cloudWorkspaceDocument(target))) return undefined;
  const key = cloudWorkspaceKey(target);
  const owner = detailOwnerGenerations.get(key) ?? ++nextDetailOwnerGeneration;
  detailOwnerGenerations.set(key, owner);
  return owner;
}
const listeners = new Set<() => void>();
// Renderer-owned shutdown wins over input captured before that request.
// Engine idle stops do not enter this map and still consume recent input.
const localStopVersions = new Map<string, number>();
let nextLocalStopVersion = 0;
export const cloudWorkspaceStopVersion = (target: CloudWorkspaceTarget) =>
  localStopVersions.get(cloudWorkspaceKey(target)) ?? 0;
function fenceCloudWorkspaceInput(target: CloudWorkspaceTarget): void {
  const workspaceKey = cloudWorkspaceKey(target);
  lifecycleIntents.delete(`${epoch}:${workspaceKey}:wake`);
  localStopVersions.delete(workspaceKey);
  localStopVersions.set(workspaceKey, ++nextLocalStopVersion);
  while (localStopVersions.size > 256) localStopVersions.delete(localStopVersions.keys().next().value!);
  for (const listener of listeners) listener();
}
const stopListeners = new Set<(target: CloudWorkspaceTarget) => void>();
/** A person on this device stops, archives or deletes a workspace. Runs before the request leaves; a machine that stops by itself never gets here. */
export function subscribeCloudWorkspaceStops(listener: (target: CloudWorkspaceTarget) => void): () => void {
  stopListeners.add(listener);
  return () => { stopListeners.delete(listener); };
}
type CloudWorkspaceRefreshListener = (
  organizations?: ReadonlySet<string>,
  catalogConfirmed?: boolean,
) => void;
const refreshListeners = new Set<CloudWorkspaceRefreshListener>();
export interface CloudWorkspaceRowsChange {
  workspaceIds: readonly string[];
  removedWorkspaceIds: readonly string[];
  repoSlugs: readonly string[];
  projectsChanged: boolean;
}
const rowListeners = new Set<(change: CloudWorkspaceRowsChange) => void>();
const engineRows = new Map<string, Workspace>();

function publishDocument(doc: CloudWorkspaceDocument): void {
  const key = cloudWorkspaceKey({ organizationId: doc.organizationId, workspaceId: doc.id });
  const previous = cloudWorkspaceDetails.peekSnapshot(key).data;
  if (previous && JSON.stringify(previous) === JSON.stringify(doc)) return;
  cloudWorkspaceDetails.setData(key, doc);
}

export const subscribeCloudWorkspaces = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
/** A lifecycle request this Mac starts or settles (cloudWorkspaceLifecycleTask): a row reads a wake as waking, not
 * asleep, before the catalog reports the machine waking, and holds Restart while a stop or restart is in flight. Kept
 * apart from catalog observers, which reconcile work. */
const lifecycleRequestListeners = new Set<() => void>();
export const subscribeCloudWorkspaceLifecycleRequests = (listener: () => void) => {
  lifecycleRequestListeners.add(listener);
  return () => { lifecycleRequestListeners.delete(listener); };
};
export const subscribeCloudWorkspaceRows = (listener: (change: CloudWorkspaceRowsChange) => void) => {
  rowListeners.add(listener);
  return () => { rowListeners.delete(listener); };
};
/** Resource revalidation opportunity, without a catalog/row mutation. Catalog
 * reads supply their scope; dormant stream replacement keeps a separate clock. */
export const subscribeCloudWorkspaceRefresh = (listener: CloudWorkspaceRefreshListener) => {
  refreshListeners.add(listener);
  return () => { refreshListeners.delete(listener); };
};
export const notifyCloudWorkspaceRefresh = (
  organizations?: ReadonlySet<string>,
  catalogConfirmationChanged?: boolean,
) => {
  for (const listener of refreshListeners) listener(organizations, catalogConfirmationChanged);
};
export const getCloudWorkspaceRows = () => rows;
export const getCloudWorkspaceDocuments = () => documents;
export const getCloudProjects = () => projects;
const documentKey = (doc: CloudWorkspaceDocument) => cloudWorkspaceKey({ organizationId: doc.organizationId, workspaceId: doc.id });

/** Provisional rows reconstruct projects synchronously, without confirming the
 * catalog or authorizing deletion from an incomplete disk snapshot. */
export function restoreCloudWorkspaceCatalog(cached: readonly CloudWorkspaceDocument[]): void {
  documents = cached.map(doc => CloudWorkspaceDocumentSchema.parse(doc));
  const confirmationChanged = catalogConfirmed;
  catalogConfirmed = false;
  rebuild(true);
  if (confirmationChanged) notifyCloudWorkspaceRefresh(undefined, false);
}
/** Logical deletion revokes reads immediately, even while the provider is
 * still removing its physical snapshot. Stopped/archived history stays readable. */
export function canReadCloudWorkspace(doc: CloudWorkspaceDocument | undefined): boolean {
  return doc !== undefined && doc.deletedAt === null &&
    doc.status !== "deleting" && doc.status !== "deleted";
}
/** Retained history stays readable on explicit access. Background retries and
 * engine mirrors wait for a running generation instead of trying to wake it. */
export function canBackgroundSyncCloudWorkspace(target: CloudWorkspaceTarget): boolean {
  const doc = cloudWorkspaceDocument(target);
  return canReadCloudWorkspace(doc) && (doc?.status === "ready" || doc?.status === "busy");
}
export function cloudCatalogNeedsFastRefresh(organizationIds?: readonly string[]): boolean {
  // Provider storage deletion can take much longer than an interactive setup
  // transition. Keep observing it at the normal cadence without refetching
  // every other workspace and its history every two seconds.
  return documents.some(doc => (!organizationIds || organizationIds.includes(doc.organizationId)) &&
    doc.deletedAt === null &&
    !["ready", "busy", "stopped", "archived", "failed", "error", "deleting", "deleted"].includes(doc.status));
}
export function cloudProjectForFolder(folder: string): Project | null {
  const target = parseCloudWorkspaceKey(folder);
  return target ? (ownerByKey.get(cloudWorkspaceKey(target)) ?? null) : null;
}
export function cloudWorkspaceDocument(
  target: CloudWorkspaceTarget,
): CloudWorkspaceDocument | undefined {
  return documents.find(
    (row) =>
      row.id === target.workspaceId &&
      row.organizationId === target.organizationId,
  );
}
/** A loaded workspace by its id alone (ids are unique across organizations). */
export function cloudWorkspaceDocumentById(workspaceId: string): CloudWorkspaceDocument | undefined {
  return documents.find((row) => row.id === workspaceId);
}
/** A loaded workspace by its permanent number in its organization. */
export function cloudWorkspaceDocumentByNumber(
  organizationId: string,
  number: number,
): CloudWorkspaceDocument | undefined {
  return documents.find((row) => row.organizationId === organizationId && row.number === number);
}
/** Resolve `<organization ID>/w/<n>` for the signed-in account. Identity only:
 * the caller reads the workspace by id, which updates the catalog. */
export function readCloudWorkspaceByNumber(address: WorkspaceAddress): Promise<CloudWorkspaceDocument> {
  return getCloudWorkspaceDocumentByNumber(address);
}

const repositoryGroupKey = (doc: CloudWorkspaceDocument) =>
  `${doc.organizationId}:${doc.repository.forge}:${`${doc.repository.owner}/${doc.repository.name}`.toLowerCase()}`;

/** One-repository groups, by key, whose workspaces all come from one project
 * named other than the repository: that project's name. */
function cloudRepositoryProjectNames(
  single: readonly CloudWorkspaceDocument[],
): Map<string, string> {
  const named = new Map<string, { id: string; name: string } | null>();
  for (const doc of single) {
    const key = repositoryGroupKey(doc);
    const project = doc.project && doc.project.name.trim().toLowerCase() !== doc.repository.name.trim().toLowerCase() ? doc.project : null;
    const seen = named.get(key);
    named.set(key, project && (seen === undefined || (seen?.id === project.id && seen.name === project.name)) ? project : null);
  }
  return new Map([...named].flatMap(([key, project]) => project ? [[key, project.name] as const] : []));
}

function rebuild(documentsChanged = false, { pruneRemovedPreferences = true } = {}): void {
  publishCloudGithubPrCapabilities(documents.filter(canReadCloudWorkspace));
  const knownKeys = new Set(
    documents
      .filter(canReadCloudWorkspace)
      .map((doc) =>
        cloudWorkspaceKey({
          organizationId: doc.organizationId,
          workspaceId: doc.id,
        }),
      ),
  );
  for (const key of engineRows.keys())
    if (!knownKeys.has(key)) engineRows.delete(key);
  const nextProjects = new Map<string, Project>();
  const nextFilterOwners = new Map<string, string>();
  const nextOwners = new Map<string, Project>();
  const layouts = new Map<string, CloudRepositoryLayout>();
  const prior = new Map(rows.map((row) => [row.id, row]));
  const readable = documents.filter(canReadCloudWorkspace);
  const severalOf = new Map(readable.map(doc => [doc, cloudWorkspaceRepositories(doc, documentKey(doc))]));
  const projectNames = cloudRepositoryProjectNames(readable.filter(doc => !severalOf.get(doc)));
  const nextRows = readable
    .map((doc) => {
      const key = cloudWorkspaceKey({
        organizationId: doc.organizationId,
        workspaceId: doc.id,
      });
      const slug = `${doc.repository.owner}/${doc.repository.name}`;
      const several = severalOf.get(doc);
      if (several) layouts.set(key, { repositories: several.map(entry => ({ repository: entry.repository, folder: entry.folder })) });
      // A workspace of several repositories is grouped under its project, which
      // joins no Mac folder (Local workspaces hold one repository); one of one
      // repository stays under its repository, as before projects.
      const projectKey = several
        ? `${doc.organizationId}:project:${doc.project?.id ?? doc.root!.split("/").pop()!}`
        : repositoryGroupKey(doc);
      const id = several ? `cloud-project:${projectKey}` : `cloud-repository:${projectKey}`;
      const name = several ? doc.project?.name ?? doc.root!.split("/").pop()! : doc.repository.name;
      const cloudProjectName = several ? undefined : projectNames.get(projectKey);
      const known = projects.find(p => p.id === id && knownKeys.has(p.repoRoot));
      const project = nextProjects.get(projectKey) ??
        (known && (!several || known.name === name) && known.cloudProjectName === cloudProjectName ? known : undefined) ?? {
          id,
          name,
          repoRoot: known?.repoRoot ?? key,
          repoSlug: `cloud-${projectKey}`,
          originUrl: several ? null : `https://${doc.repository.forge}/${slug}.git`,
          isGitRepository: true,
          addedAt: known?.addedAt ?? Date.parse(doc.createdAt),
          ...(cloudProjectName ? { cloudProjectName } : {}),
        };
      nextProjects.set(projectKey, project);
      nextFilterOwners.set(project.id, sidebarRepositoryFilterOwner(doc.createdBy, doc.organizationId));
      nextOwners.set(key, project);
      const engine = engineRows.get(key);
      // The worker row is read once when this Mac connects; the GitHub pin (branch and base) moves with each acknowledged
      // checkout report.
      const branch = doc.github?.branch || engine?.branch || doc.name;
      const github = doc.github?.branch === branch ? doc.github : undefined;
      const row: Workspace = {
        ...engine,
        id: key,
        path: key,
        repoSlug: project.repoSlug,
        repoRoot: key,
        organizationId: doc.organizationId,
        placement: "cloud",
        // The control plane numbers and titles cloud workspaces, not the worker.
        number: doc.number ?? null,
        title: doc.title,
        kind: engine?.kind ?? "code",
        branch,
        baseBranch: github?.baseBranch || engine?.baseBranch || doc.repository.revision,
        status: engine?.status ?? "in-progress",
        createdAt: Date.parse(doc.createdAt),
        archivedAt:
          doc.status === "archived" ? Date.parse(doc.updatedAt) : null,
        stashRef: null,
        prNumber: github ? github.prNumber : engine?.prNumber ?? null,
        prState: github ? github.prState : engine?.prState ?? null,
        prUrl: github ? github.prUrl : engine?.prUrl ?? null,
        prTitle: github ? github.prTitle ?? null : engine?.prTitle ?? null,
        agentId: engine?.agentId ?? null,
        lastActiveAt: engine?.lastActiveAt ?? null,
        present: true,
        ...(doc.project ? { project: doc.project } : {}),
        ...(several ? { repositories: several.map((entry, index) => index === 0 ? { ...entry, branch: doc.github?.branch || engine?.branch || entry.branch,
          baseBranch: github?.baseBranch || engine?.baseBranch || entry.baseBranch,
          prNumber: github ? github.prNumber : engine?.prNumber ?? null, prState: github ? github.prState : engine?.prState ?? null,
          prUrl: github ? github.prUrl : engine?.prUrl ?? null, prTitle: github ? github.prTitle ?? null : engine?.prTitle ?? null } : entry) } : {}),
        setupState:
          ["failed", "error"].includes(doc.status)
            ? "failed"
            : ["ready", "busy", "stopped", "archived"].includes(doc.status)
              ? "passed"
              : "running",
      };
      // One mark for a workspace of several repositories (combinedPullRequest states the rule).
      if (row.repositories) Object.assign(row, combinedPullRequest(row.repositories));
      const old = prior.get(key);
      const next = old && catalogOnlyRows.has(old) === !engine && JSON.stringify(old) === JSON.stringify(row) ? old : row;
      if (!engine) catalogOnlyRows.add(next);
      return next;
    });
  ownerByKey = nextOwners;
  publishCloudRepositoryLayouts(layouts);
  const newProjects = [...nextProjects.values()];
  const projectsChanged =
    newProjects.length !== projects.length ||
    newProjects.some((row, i) => row !== projects[i]);
  if (projectsChanged) {
    const retainedIds = new Set(newProjects.map(project => project.id));
    if (pruneRemovedPreferences) {
      for (const project of projects) {
        const owner = repositoryFilterOwners.get(project.id);
        if (!retainedIds.has(project.id) && owner !== undefined) forgetSidebarRepositoryFilter(project.id, owner);
      }
    }
    projects = newProjects;
  }
  repositoryFilterOwners = nextFilterOwners;
  const nextById = new Map(nextRows.map(row => [row.id, row]));
  const removedWorkspaceIds = [...prior.keys()].filter(id => !nextById.has(id));
  if (documentsChanged && pruneRemovedPreferences) {
    const removed = [
      ...removedWorkspaceIds,
      ...documents.filter(doc => !canReadCloudWorkspace(doc)).map(documentKey),
    ];
    forgetViewedWorkspaces(removed);
    forgetLastRunActions(removed);
    if (removed.length) {
      const removedKeys = new Set(removed);
      useTerminalPanelLayoutStore.getState().clearFolders((scope) => {
        const target = parseCloudWorkspaceKey(scope);
        return !!target && removedKeys.has(cloudWorkspaceKey(target));
      });
    }
  }
  const changed = [...rows.filter(row => nextById.get(row.id) !== row),
    ...nextRows.filter(row => prior.get(row.id) !== row)];
  if (
    nextRows.length !== rows.length ||
    nextRows.some((row, i) => row !== rows[i])
  )
    rows = nextRows;
  if (changed.length || projectsChanged) {
    const change = {
      workspaceIds: [...new Set(changed.map(row => row.id))],
      removedWorkspaceIds,
      repoSlugs: [...new Set(changed.map(row => row.repoSlug))],
      projectsChanged,
    };
    for (const listener of rowListeners) listener(change);
  }
  // Status/capability observers still see document changes even when their
  // workspace projection is unchanged; those changes are not cache invalidation.
  if (documentsChanged || changed.length || projectsChanged)
    for (const listener of listeners) listener();
}

export function acceptCloudWorkspaceDocument(
  document: CloudWorkspaceDocument,
  detailReadGeneration?: number,
): void {
  const doc = CloudWorkspaceDocumentSchema.parse(document);
  const prior = documents.find((row) => documentKey(row) === documentKey(doc));
  if (
    prior &&
    (prior.version > doc.version ||
      Date.parse(prior.updatedAt) > Date.parse(doc.updatedAt))
  )
    return;
  if (!canReadCloudWorkspace(doc)) detailOwnerGenerations.delete(cloudWorkspaceKey({
    organizationId: doc.organizationId, workspaceId: doc.id,
  }));
  if (prior && JSON.stringify(prior) === JSON.stringify(doc)) {
    if (detailReadGeneration === undefined) detailCatalogGenerations.delete(prior);
    return;
  }
  if (detailReadGeneration === undefined) detailCatalogGenerations.delete(doc);
  else detailCatalogGenerations.set(doc, detailReadGeneration);
  documents = prior
    ? documents.map(row => row === prior ? doc : row)
    : [...documents, doc];
  settleLifecycleIntents(doc);
  publishDocument(doc);
  rebuild(true);
}


export function acceptCloudEngineWorkspace(
  target: CloudWorkspaceTarget,
  workspace: Workspace,
  generation = epoch,
): void {
  if (generation !== epoch || !cloudWorkspaceDocument(target)) return;
  engineRows.set(cloudWorkspaceKey(target), workspace);
  rebuild();
}

/** Puts one read's rows in place. `before` is what was known when that read began. Returns whether anything changed. */
function mergeCatalog(snapshot: CloudWorkspaceCatalogSnapshot, organizations: ReadonlySet<string> | undefined,
  before: readonly CloudWorkspaceDocument[], readGeneration: number): boolean {
  if (organizations && snapshot.workspaces.some(row => !organizations.has(row.organizationId)))
    throw new Error("Cloud catalog returned another organization");
  const next = snapshot.workspaces, shown = documents;
  // A create or detail refresh may win while the aggregate list is in flight.
  const changed = documents.filter(
    (row) => before.find((old) => documentKey(old) === documentKey(row)) !== row,
  );
  const refreshed = next.map(raw => {
    const row = CloudWorkspaceDocumentSchema.parse(raw);
    const prior = documents.find(old => documentKey(old) === documentKey(row));
    return prior && (prior.version > row.version || JSON.stringify(prior) === JSON.stringify(row)) ? prior : row;
  });
  if (organizations || snapshot.complete === false) {
    const remaining = new Map(refreshed.map(row => [documentKey(row), row]));
    // Preserve the aggregate order and references of every untouched owner.
    documents = documents.flatMap(row => {
      if (organizations && !organizations.has(row.organizationId)) return [row];
      const replacement = remaining.get(documentKey(row)); remaining.delete(documentKey(row));
      return replacement ? [replacement] : snapshot.complete === false ? [row] : [];
    }).concat([...remaining.values()]);
  } else documents = refreshed;
  for (const row of changed) {
    if (organizations && !organizations.has(row.organizationId)) continue;
    const listed = documents.find((item) => documentKey(item) === documentKey(row));
    // In its place already, as after the early list of the same read.
    if (listed === row) continue;
    // A pre-list detail is not a concurrent create receipt. The newer
    // catalog omission wins regardless of which response completes first.
    if (!listed && (detailCatalogGenerations.get(row) ?? readGeneration) < readGeneration)
      continue;
    if (
      !listed ||
      row.version > listed.version ||
      (row.version === listed.version &&
        Date.parse(row.updatedAt) >= Date.parse(listed.updatedAt))
    )
      documents = organizations && listed
        ? documents.map(item => documentKey(item) === documentKey(row) ? row : item)
        : [...documents.filter((item) => documentKey(item) !== documentKey(row)), row];
  }
  const documentsChanged = JSON.stringify(shown) !== JSON.stringify(documents);
  const currentOwners = new Set(documents.filter(canReadCloudWorkspace).map(row => cloudWorkspaceKey({
    organizationId: row.organizationId, workspaceId: row.id,
  })));
  for (const key of new Set([...detailOwnerGenerations.keys(), ...cloudWorkspaceDetails.keys()])) {
    if (currentOwners.has(key)) continue;
    const hadRead = detailOwnerGenerations.delete(key);
    if (hadRead || cloudWorkspaceDetails.peekSnapshot(key).data !== undefined)
      cloudWorkspaceDetails.forget(key);
  }
  for (const row of documents) {
    settleLifecycleIntents(row);
    publishDocument(row);
  }
  for (const id of snapshot.organizationIds ?? []) listedOrganizations.add(id);
  return documentsChanged;
}

async function readCatalog(fetchSnapshot: (first: (snapshot: CloudWorkspaceCatalogSnapshot) => void) => Promise<CloudWorkspaceCatalogSnapshot>,
  organizations?: ReadonlySet<string>): Promise<CloudWorkspaceCatalogSnapshot | null> {
  const scope = organizations ? JSON.stringify([...organizations].sort()) : "global";
  if (inflight) {
    if (inflightScope === scope) return inflight;
    const account = epoch;
    // A caller requesting a different observation must actually read it.
    // Preserve one flight while a global catch-up waits behind a scoped poll.
    await inflight.catch(() => null);
    if (account !== epoch) return null;
    return readCatalog(fetchSnapshot, organizations);
  }
  const version = epoch;
  const readGeneration = ++catalogReadGeneration;
  const before = documents;
  // The organization on screen shows as soon as its own list is here. The whole read confirms the catalog, and only it
  // asks others to read again.
  const flight = fetchSnapshot(first => {
    if (version !== epoch) return;
    rebuild(mergeCatalog(first, new Set(first.organizationIds), before, readGeneration));
    announceListed();
  })
    .then((snapshot) => {
      if (version !== epoch) return null;
      const documentsChanged = mergeCatalog(snapshot, organizations, before, readGeneration);
      const priorCatalogConfirmed = catalogConfirmed;
      if (!organizations || snapshot.complete === false) catalogConfirmed = snapshot.complete !== false;
      const confirmationChanged = priorCatalogConfirmed !== catalogConfirmed;
      rebuild(documentsChanged);
      announceListed();
      notifyCloudWorkspaceRefresh(
        organizations,
        confirmationChanged ? catalogConfirmed : undefined,
      );
      return { workspaces: [...documents], catalogVersion: snapshot.catalogVersion, complete: snapshot.complete };
    })
    .finally(() => {
      if (inflight === flight) { inflight = null; inflightScope = undefined; }
    });
  inflight = flight;
  inflightScope = scope;
  return flight;
}

export async function refreshCloudWorkspaceCatalog(organizationIds?: readonly string[]): Promise<void> {
  if (organizationIds === undefined) {
    await readCatalog(first => listCloudWorkspaceCatalogSnapshot(undefined, first));
    return;
  }
  const organizations = new Set(organizationIds), account = epoch;
  if (!organizations.size) return;
  try {
    await readCatalog(async () => {
      const workspaces: CloudWorkspaceDocument[] = [];
      let complete = true;
      for (const organizationId of organizations) {
        if (account !== epoch) throw new Error("Cloud account changed");
        const snapshot = await listCloudWorkspaceCatalogSnapshot(organizationId);
        workspaces.push(...snapshot.workspaces);
        if (snapshot.complete === false) complete = false;
      }
      return { workspaces, catalogVersion: null, complete, organizationIds: [...organizations] };
    }, organizations);
  } catch (error) {
    // Membership can end before the cached account snapshot changes. The
    // global route still authorizes guest access and removes revoked rows.
    if (account === epoch && error instanceof ControlPlaneError && [403, 404].includes(error.status))
      await refreshCloudWorkspaceCatalog();
    else throw error;
  }
}

/** A read begun before ready/reset cannot acknowledge the new stream revision. */
export async function refreshCloudWorkspaceStreamSnapshot(): Promise<CloudWorkspaceCatalogSnapshot> {
  const account = epoch;
  if (inflight) await inflight;
  if (account !== epoch) throw new Error("Cloud account changed");
  const result = await readCatalog(first => listCloudWorkspaceCatalogSnapshot(undefined, first));
  if (!result || account !== epoch) throw new Error("Cloud catalog observation changed");
  return result;
}

export async function refreshCloudWorkspace(
  target: CloudWorkspaceTarget,
  reason: CloudWorkspaceDetailReason,
): Promise<CloudWorkspaceDocument> {
  const version = epoch;
  const original = cloudWorkspaceDocument(target);
  const readGeneration = catalogReadGeneration;
  const generation = cloudWorkspaceDocument(target)?.generation.number;
  const owner = cloudWorkspaceKey(target);
  const ownerGeneration = detailOwnerGenerations.get(owner) ?? ++nextDetailOwnerGeneration;
  const key = JSON.stringify([version, target.organizationId, target.workspaceId, generation, ownerGeneration]);
  const pending = detailReads.get(key);
  if (pending) return pending;
  if (detailReads.size >= 128) throw new Error("Too many cloud catalog reads");
  detailOwnerGenerations.set(owner, ownerGeneration);
  const flight = getCloudWorkspaceDocument(target, reason).then(doc => {
    if (version !== epoch) throw new Error("Cloud account changed");
    if (detailOwnerGenerations.get(owner) !== ownerGeneration)
      throw new Error("Cloud workspace was removed while loading details");
    if (doc.id !== target.workspaceId || doc.organizationId !== target.organizationId)
      throw new Error("Cloud catalog returned a different workspace");
    const current = cloudWorkspaceDocument(target);
    if (current && current.generation.number !== doc.generation.number &&
        (current.version >= doc.version || current.generation.number > doc.generation.number && !isCloudWorkspaceLifecyclePending(doc)))
      throw new Error("Cloud workspace generation changed");
    if (current && current !== original && current.version >= doc.version) return current;
    // A newer stopped/deleted document must win over a late ready read, too.
    acceptCloudWorkspaceDocument(doc, readGeneration);
    return cloudWorkspaceDocument(target)!;
  }).finally(() => {
    if (detailReads.get(key) === flight) detailReads.delete(key);
    if (!cloudWorkspaceDocument(target) && detailOwnerGenerations.get(owner) === ownerGeneration)
      detailOwnerGenerations.delete(owner);
  });
  detailReads.set(key, flight);
  return flight;
}

const titleReads = new Map<string, { epoch: number; timer: ReturnType<typeof setTimeout> }>();
/** After the first mirror push, the control plane names the workspace. */
const TITLE_READ_DELAYS_MS = [2_000, 8_000, 20_000] as const;

/** A chat in this cloud workspace was just named. The control plane gives the
 * workspace that name when the worker mirrors the chat, so re-read its
 * document a few bounded times instead of waiting for the next catalog pass.
 * Stops once the document is titled, on an account change, or when the
 * control plane predates titles (`title` absent). */
export function refreshCloudWorkspaceTitleSoon(target: CloudWorkspaceTarget): void {
  const key = cloudWorkspaceKey(target);
  if (titleReads.get(key)?.epoch === epoch) return;
  const started = epoch;
  const attempt = (index: number) => {
    const doc = cloudWorkspaceDocument(target);
    if (epoch !== started || !doc || doc.title !== null || !canReadCloudWorkspace(doc) ||
        index >= TITLE_READ_DELAYS_MS.length) {
      if (titleReads.get(key)?.epoch === started) titleReads.delete(key);
      return;
    }
    titleReads.set(key, {
      epoch: started,
      timer: setTimeout(() => {
        void refreshCloudWorkspace(target, "title").catch(() => {}).finally(() => attempt(index + 1));
      }, TITLE_READ_DELAYS_MS[index]),
    });
  };
  attempt(0);
}

export function clearCloudWorkspaceCatalog(): void {
  resetCloudPrDirect();
  // Another account's attributions never carry over.
  clearChatSenders();
  for (const { timer } of titleReads.values()) clearTimeout(timer);
  titleReads.clear();
  clearCloudComposerPrs();
  epoch++;
  const confirmationChanged = catalogConfirmed;
  catalogConfirmed = false;
  inflight = null;
  inflightScope = undefined;
  detailReads.clear();
  detailOwnerGenerations.clear();
  documents = [];
  listedOrganizations.clear();
  listsFailed = false;
  engineRows.clear();
  cloudWorkspaceDetails.clear();
  lifecycleIntents.clear();
  localStopVersions.clear();
  // Account retirement invalidates subscribers even before the first create
  // receipt or list has published any confirmed documents.
  // Account retirement keeps preferences for when this owner returns.
  rebuild(true, { pruneRemovedPreferences: false });
  announceListed();
  if (confirmationChanged) notifyCloudWorkspaceRefresh(undefined, false);
}

const ARCHIVE_UNDONE = "CloudWorkspaceArchiveUndone";

/** An archive whose workspace stopped without its archive mark: a start (an
 * Unarchive, here or on another device) cleared it while the machine stopped. */
function undone(operation: string, doc: CloudWorkspaceDocument): Error | null {
  if (operation !== "archive" || doc.status !== "stopped") return null;
  const error = new Error("The cloud workspace was unarchived before its archive finished");
  error.name = ARCHIVE_UNDONE;
  return error;
}

export function isCloudWorkspaceArchiveUndone(error: unknown): boolean {
  return error instanceof Error && error.name === ARCHIVE_UNDONE;
}

/** Why a lifecycle action waits: this Mac's earlier request for the workspace has not settled. */
export const CLOUD_LIFECYCLE_STILL_RUNNING = "The cloud workspace operation is still running. Its status will update when it finishes.";

type LifecycleIntent = { id: string; task?: Promise<CloudWorkspaceDocument>; owner?: number; generation?: number; version?: number; reason?: "interaction" };
const lifecycleIntents = new Map<string, LifecycleIntent>();
export function cloudWorkspaceLifecycleTask(
  target: CloudWorkspaceTarget,
  operation: "wake" | "stop" | "restart" | "recover" | "archive" | "delete",
): Promise<CloudWorkspaceDocument> | undefined {
  return lifecycleIntents.get(`${epoch}:${cloudWorkspaceKey(target)}:${operation}`)?.task;
}

/** Observe an accepted lifecycle operation; never submit a second mutation. */
export async function waitForCloudWorkspaceLifecycle(
  target: CloudWorkspaceTarget,
  operation: "wake" | "stop" | "restart" | "recover" | "archive" | "delete",
  initial: CloudWorkspaceDocument,
): Promise<CloudWorkspaceDocument> {
  const account = epoch;
  // Recover stops a failed workspace's machine and starts it again: like restart, it ends running.
  const terminal = operation === "wake" || operation === "restart" || operation === "recover" ? ["ready", "busy"]
    : [operation === "archive" ? "archived" : operation === "delete" ? "deleted" : "stopped"];
  if (terminal.includes(initial.status)) return initial;
  // The accepted document can still carry an earlier error, such as a past
  // setup incident. Only a different error or a failed status ends the wait.
  const earlier = initial.error;
  const failure = (current: CloudWorkspaceDocument) =>
    current.status === "failed" || (current.error !== null &&
      (current.error.code !== earlier?.code || current.error.message !== earlier.message))
      ? new Error(current.error?.message ?? "The cloud workspace operation failed")
      : null;
  const refused = failure(initial) ?? undone(operation, initial);
  if (refused) throw refused;
  return new Promise((resolve, reject) => {
    let settled = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const safety = setTimeout(() => fail(new Error(CLOUD_LIFECYCLE_STILL_RUNNING)), 60_000);
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(safety);
      off();
      offTrust();
    };
    const fail = (error: unknown) => {
      if (settled) return;
      cleanup();
      reject(error);
    };
    const observe = () => {
      if (settled) return;
      try {
        if (account !== epoch) throw new Error("Cloud account changed");
        const current = cloudWorkspaceDocument(target);
        if (!current) throw new Error("Cloud workspace access changed");
        if (terminal.includes(current.status)) {
          cleanup();
          resolve(current);
        } else {
          const error = failure(current) ?? undone(operation, current);
          if (error) throw error;
        }
      } catch (error) { fail(error); }
    };
    // catalog-delivery-v1: while hints are pushed under proof, the hint-driven read settles the wait and this one reads
    // only after CATALOG_SETTLED_FALLBACK_MS without a confirmed document. A dropped, renewed, polled or stale stream
    // returns it to the one-second poll at once, for the rest of the wait.
    let hints = catalogTrustEpoch(), confirmed = cloudWorkspaceDocument(target), confirmedAt = Date.now();
    const onHints = () => {
      if (hints !== null && !catalogHintsTrusted(hints, Date.now() + CATALOG_SETTLED_FALLBACK_MS)) hints = null;
      return hints !== null;
    };
    const poll = (delay?: number) => {
      if (settled) return;
      if (reading || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        observe();
        if (settled) return;
        reading = true;
        void refreshCloudWorkspace(target, "lifecycle").then(() => {
          reading = false;
          confirmedAt = Date.now();
          observe();
          if (!settled) poll();
        }, fail);
      }, delay ?? (onHints() ? Math.max(0, confirmedAt + CATALOG_SETTLED_FALLBACK_MS - Date.now()) : 1_000));
    };
    const rearm = (delay?: number) => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      poll(delay);
    };
    // Exact catalog events can finish even while the fallback read is hung.
    const off = subscribeCloudWorkspaces(() => {
      observe();
      if (settled || hints === null) return;
      const current = cloudWorkspaceDocument(target);
      if (current === confirmed) return;
      confirmed = current;
      confirmedAt = Date.now();
      rearm();
    });
    const offTrust = hints === null ? () => {} : subscribeCatalogTrust(() => {
      if (settled || hints === null || onHints()) return;
      rearm(Math.max(0, confirmedAt + 1_000 - Date.now()));
    });
    observe();
    if (!settled) poll();
  });
}
function settleLifecycleIntents(doc: CloudWorkspaceDocument): void {
  const wakeKey = `${epoch}:${cloudWorkspaceKey({ organizationId: doc.organizationId, workspaceId: doc.id })}:wake`;
  const wake = lifecycleIntents.get(wakeKey);
  // A later Stop/failure is a confirmed outcome, not an uncertain transport
  // retry. An unchanged stopped read must keep the original idempotency key.
  if (wake && doc.version > (wake.version ?? -1) &&
      !(doc.generation.number > (wake.generation ?? doc.generation.number) && ["stopping", "stopped"].includes(doc.status)) &&
      ["stopping", "stopped", "failed", "error", "archiving", "archived", "deleting", "deleted"].includes(doc.status))
    lifecycleIntents.delete(wakeKey);
  const operation = ["ready", "busy"].includes(doc.status)
    ? "wake"
    : (
        { stopped: "stop", archived: "archive", deleted: "delete" } as Record<
          string,
          string
        >
      )[doc.status];
  if (operation && (operation !== "wake" || !wake || doc.version > (wake.version ?? -1)))
    lifecycleIntents.delete(
      `${epoch}:${cloudWorkspaceKey({ organizationId: doc.organizationId, workspaceId: doc.id })}:${operation}`,
    );
  // A late HTTP receipt may arrive after rollback has already become ready.
  // Remember the target observed during progress even after the map settles.
  if (wake && isCloudWorkspaceLifecyclePending(doc)) wake.generation = doc.generation.number;
}
export async function manageCloudWorkspace(
  target: CloudWorkspaceTarget,
  operation: "wake" | "stop" | "restart" | "recover" | "archive" | "delete",
  wait = false,
  reason?: "interaction",
  wakeIntentId?: string,
): Promise<CloudWorkspaceDocument> {
  const workspaceKey = cloudWorkspaceKey(target);
  const key = `${epoch}:${workspaceKey}:${operation}`;
  if (operation === "stop" || operation === "archive" || operation === "delete") for (const listener of stopListeners) listener(target);
  const owner = operation === "wake"
    ? detailOwnerGenerations.get(workspaceKey) ?? ++nextDetailOwnerGeneration : undefined;
  if (owner !== undefined) detailOwnerGenerations.set(workspaceKey, owner);
  const generation = cloudWorkspaceDocument(target)?.generation.number;
  const previous = lifecycleIntents.get(key);
  const intent: LifecycleIntent = previous && (!wakeIntentId || previous.id === wakeIntentId) && (operation !== "wake" || previous.owner === owner &&
      (previous.generation === generation || generation !== undefined && previous.generation !== undefined &&
        (generation >= previous.generation || isCloudWorkspaceLifecyclePending(cloudWorkspaceDocument(target)))))
    ? previous : { id: wakeIntentId ?? crypto.randomUUID(), owner, generation, version: cloudWorkspaceDocument(target)?.version, reason: operation === "wake" ? reason : undefined };
  if (intent.task) {
    const doc = await intent.task;
    return wait ? waitForCloudWorkspaceLifecycle(target, operation, doc) : doc;
  }
  if (operation !== "wake") {
    // A later explicit wake (including Restart) is a new intent. Do not reuse
    // the receipt for an upgrade that this Stop supersedes, even across N+1.
    fenceCloudWorkspaceInput(target);
  }
  const version = epoch;
  const task = (async () => {
    // Preserve the initiating reason as well as the key on shared sends and
    // uncertain retries; never retag an already submitted lifecycle intent.
    let doc = await (intent.reason
      ? changeCloudWorkspaceLifecycle(target, operation, intent.id, intent.reason)
      : changeCloudWorkspaceLifecycle(target, operation, intent.id));
    if (version !== epoch) throw new Error("Cloud account changed");
    if (operation === "wake") {
      if (detailOwnerGenerations.get(workspaceKey) !== owner)
        throw new Error("Cloud workspace was removed while waking");
      if (doc.id !== target.workspaceId || doc.organizationId !== target.organizationId)
        throw new Error("Cloud wake returned a different workspace");
      const current = cloudWorkspaceDocument(target);
      const expected = intent.generation;
      if (expected !== undefined && (!current ||
          doc.generation.number < expected && !isCloudWorkspaceLifecyclePending(doc) ||
          current.generation.number < expected && !isCloudWorkspaceLifecyclePending(current)))
        throw new Error("Cloud workspace generation changed while waking");
      if (generation !== undefined && (!canReadCloudWorkspace(current) || !current?.capabilities.canWrite))
        throw new Error("Cloud workspace access changed while waking");
    }
    acceptCloudWorkspaceDocument(doc);
    if (operation === "wake") doc = cloudWorkspaceDocument(target)!;
    if (operation === "wake" && !["waking", "provisioning", "setting_up"].includes(doc.status) &&
        !(doc.status === "stopping" && doc.generation.number > (generation ?? doc.generation.number)) && lifecycleIntents.get(key) === intent)
      lifecycleIntents.delete(key);
    const terminal =
      operation === "wake" || operation === "restart" || operation === "recover"
        ? ["ready", "busy"]
        : [
            operation === "archive"
              ? "archived"
              : operation === "delete"
                ? "deleted"
                : "stopped",
          ];
    if (terminal.includes(doc.status) && lifecycleIntents.get(key) === intent) lifecycleIntents.delete(key);
    return doc;
  })().catch(error => {
    // A definitive rejection cannot become a successful replay. Retain the
    // identity only when the server's outcome is still unknown (network/5xx).
    if ((operation === "wake" || operation === "stop" || operation === "restart" || operation === "recover") && error instanceof ControlPlaneError &&
        error.status >= 400 && error.status < 500 && error.status !== 408 &&
        lifecycleIntents.get(key) === intent)
      lifecycleIntents.delete(key);
    throw error;
  }).finally(() => {
    if (intent.task === task) delete intent.task;
    for (const listener of lifecycleRequestListeners) listener();
  });
  intent.task = task;
  lifecycleIntents.set(key, intent);
  for (const listener of lifecycleRequestListeners) listener();
  const doc = await task;
  return wait ? waitForCloudWorkspaceLifecycle(target, operation, doc) : doc;
}

export async function cloudWorkspaceOperation(
  target: CloudWorkspaceTarget,
  op: string,
  _params?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (op === "workspace.recover") throw new Error("Cloud workspaces have no checkpoint recovery");
  const key = cloudWorkspaceKey(target);
  const operation =
    op === "workspace.archive"
      ? "archive"
      : op === "workspace.delete"
        ? "delete"
        : "wake";
  const doc = await manageCloudWorkspace(target, operation, true);
  const workspace = rows.find((row) => row.id === key);
  if (operation === "archive")
    return { archivedAt: Date.parse(doc.updatedAt), stashRef: null, workspace };
  if (operation === "delete") return { ok: true };
  return {
    restoredAt: Date.parse(doc.updatedAt),
    conflicts: [],
    path: key,
    branch: workspace?.branch ?? doc.name,
    adaptations: [],
    workspace,
  };
}


// Team sharing: a 409 workspace_read_only means this account only reads the
// workspace now (a transfer, a role change). Read its document again, so the
// view becomes read-only from the server's answer rather than a local guess.
// The opt-in on a workspace's own requests follows the viewer's role in the document held here.
registerSharingRoleLookup(workspaceId => cloudWorkspaceDocumentById(workspaceId)?.sharing?.viewerRole);
subscribeWorkspaceReadOnly(workspaceId => {
  const doc = cloudWorkspaceDocumentById(workspaceId);
  if (doc) void refreshCloudWorkspace({ organizationId: doc.organizationId, workspaceId }, "read_only").catch(() => {});
});

/** A workspace of several repositories' repositories, each a folder of its project
 * folder keyed `<workspace key>/<folder>`; undefined for one repository. */
export function cloudWorkspaceRepositories(doc: CloudWorkspaceDocument, key: string): WorkspaceRepository[] | undefined {
  const root = doc.root, list = doc.repositories;
  if (!root || !list || list.length < 2) return undefined;
  const entries = list.map(entry => {
    const folder = entry.checkoutPath.startsWith(`${root}/`) ? entry.checkoutPath.slice(root.length + 1) : "";
    // The branch a repository is on is its checkout's, once reported; its pull request only while it is on that branch.
    const branch = entry.github?.branch ?? entry.branch;
    const github = entry.github && entry.github.branch === branch ? entry.github : undefined;
    const environment = entry.environment?.state === "failed" || entry.environment?.state === "unavailable" ? entry.environment.state : undefined;
    return { repository: entry.repository, folder, target: `${key}/${folder}`, branch, baseBranch: entry.github?.baseBranch ?? entry.baseBranch,
      prNumber: github?.prNumber ?? null, prState: github?.prState ?? null, prUrl: github?.prUrl ?? null, prTitle: github?.prTitle ?? null,
      ...(environment ? { environment } : {}) };
  });
  return entries.every(entry => entry.folder && !entry.folder.includes("/")) && new Set(entries.map(entry => entry.folder)).size === entries.length
    ? entries : undefined;
}
