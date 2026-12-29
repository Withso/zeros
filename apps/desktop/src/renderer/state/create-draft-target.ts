import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { cloudWorkspaceDocument } from "./cloud-workspace-catalog";
import { findProjectForFolder } from "./workspace-resolution";
import type { Project } from "./projects-store";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { CONTROL_PLANE_URL } from "../features/team/control-plane";
import { getActiveCloudOrganizationIdSnapshot, getActiveOrganizationIdSnapshot, getTeamStoreState } from "../features/team/team-store";
import { createDrafts, parseRemoteDraftKey } from "../features/remote-hosts/remote-create-drafts";
import { useCreateComposerHasDraft, createComposerDraftOwner, createComposerDrafts, parseCreateComposerDraftKey } from "./create-composer-drafts";
import { createDraftNotes, onWorkspaceWork } from "./create-draft-notes";

// Local drafts are shared by the device. The decision to return to one belongs
// only to the account and organization where the person was writing.
export function createNoteOwner() {
  return JSON.stringify([CONTROL_PLANE_URL, getTeamStoreState().me?.user.id ?? null, getActiveOrganizationIdSnapshot()]);
}

export function editedCreateDraft(key: string) {
  createDraftNotes.set(createNoteOwner(), key);
}

export function createDraftTarget(account: string | null) {
  const key = createDraftNotes.get(createNoteOwner());
  if (!key) return null;
  const scope = parseCreateComposerDraftKey(key);
  if (scope) {
    if (!createComposerDrafts.get(key)) return null;
    if (scope.owner === "local") return scope;
    const owner = createComposerDraftOwner({
      backend: CONTROL_PLANE_URL, userId: account, organizationId: getActiveCloudOrganizationIdSnapshot(),
    });
    return scope.placement === "cloud" && scope.owner === owner ? scope : null;
  }
  const remote = parseRemoteDraftKey(key);
  return remote && remote.account === account && createDrafts.get(remote)
    ? { placement: "remote" as const, hostId: remote.hostId, project: remote.repositoryId } : null;
}

export function onWorkspaceCreated(key: string | null) {
  return createDraftNotes.onCreated(createNoteOwner(), key);
}

function workedElsewhere(folder: string, projects: readonly Project[], target: NonNullable<ReturnType<typeof createDraftTarget>>) {
  const cloud = parseCloudWorkspaceKey(folder);
  if (cloud) {
    if (cloud.organizationId !== getActiveCloudOrganizationIdSnapshot()) return false;
    const doc = cloudWorkspaceDocument(cloud);
    if (!doc) return false;
    const project = doc.project && (doc.repositories?.length ?? 0) > 1
      ? `project:${doc.project.id}` : `${doc.repository.owner}/${doc.repository.name}`.toLowerCase();
    return target.placement !== "cloud" || target.project !== project;
  }
  const remote = parseRemoteWorkspaceKey(folder);
  if (remote) {
    const row = activeRemoteHostBridge()?.rows.view().find(item => item.key === folder);
    return !!row && (target.placement !== "remote" || target.hostId !== remote.hostId || target.project !== row.repository.repositoryId);
  }
  const project = findProjectForFolder(folder, projects);
  return !!project && (target.placement !== "local" || target.project !== project.repoRoot);
}

// Presence includes older drafts without a shortcut. Only the shortcut
// decides which project opens.
const subscribeRemoteDrafts = (listener: () => void) => createDrafts.subscribe(listener);
export function useCreateDraftPresence(account: string | null, includeLocal: boolean, shown: (hostId: string) => boolean) {
  const owner = createComposerDraftOwner({
    backend: CONTROL_PLANE_URL, userId: account, organizationId: getActiveOrganizationIdSnapshot(),
  });
  const local = useCreateComposerHasDraft(includeLocal && owner !== "local" ? "local" : null);
  const cloud = useCreateComposerHasDraft(owner);
  const remote = useSyncExternalStore(subscribeRemoteDrafts, () => createDrafts.hasDraft(account, shown));
  return local || cloud || remote;
}

export function useCreateDraftTarget(account: string | null, projects: readonly Project[]) {
  const owner = createNoteOwner();
  useSyncExternalStore(createDraftNotes.subscribe, () => createDraftNotes.get(owner));
  useLayoutEffect(() => onWorkspaceWork(folder => {
    if (owner !== createNoteOwner()) return;
    const target = createDraftTarget(account);
    if (target && workedElsewhere(folder, projects, target)) createDraftNotes.set(owner, undefined);
  }), [account, owner, projects]);
  return createDraftTarget(account);
}

// A new tab can open Create while Create is already showing. In that case
// the route may stay identical, but the opening has a new destination.
let busy = false;
export function useCreateBusy(creating: boolean) {
  useLayoutEffect(() => {
    if (!creating) return;
    busy = true;
    return () => { busy = false; };
  }, [creating]);
}
export function createIsBusy() { return busy; }

let reopen: (() => void) | undefined;
export function reopenCreateDraft() { reopen?.(); }
export function useCreateOpening() {
  const [opening, setOpening] = useState(0);
  useLayoutEffect(() => {
    reopen = () => setOpening(value => value + 1);
    return () => { reopen = undefined; };
  }, []);
  return opening;
}
