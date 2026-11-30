import { toast } from "../../shared/ui/primitives/elements";
import { registerAttachmentSourceOwner } from "../../features/agent/attachment-source-retention";
import { getLiveChatDraft } from "../../features/agent/composer-live-drafts";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { ControlPlaneError } from "../../features/team/control-plane";
import { getActiveCloudOrganizationIdSnapshot, getOrganizationStoreGeneration } from "../../features/team/team-store";
import { cloudWorkspaceKey, type CloudWorkspaceTarget } from "../../platform/bridge/cloud-workspace-key";
import { cloudCatalogGeneration, cloudWorkspaceDocument, manageCloudWorkspace, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { composerDraftHasPayload } from "../../state/composer-draft-payload";
import { createComposerDrafts } from "../../state/create-composer-drafts";
import { clearWorkspaceSettling } from "../../state/pending-workspaces";
import { selectActiveFolder, useWorkspaceStore } from "../../state/workspace-store";
import { rememberCreatePlacement } from "./create-placement";
import type { DispatcherComposerConfiguration, DispatcherCreatePayload } from "./dispatcher-composer";

export function showCloudCreateFailure(repository: string, error: { code?: string; message?: string }) {
  const id = `cloud-create-failure:${getActiveCloudOrganizationIdSnapshot()}:${repository}`;
  if (error.code === "repository_empty") {
    toast.error("This repository is empty", {
      id,
      description: error.message?.startsWith("Add a first commit to ") ? error.message
        : `Add a first commit to ${repository} on GitHub, then press Create again.`,
    });
    return;
  }
  toast.error("Couldn't confirm cloud workspace creation", {
    id,
    description: error.code === "repository_branch_not_found"
      ? `${error.message ?? "The selected base branch is missing."} Choose an existing branch and press Create again.`
      : error.message ?? "Press Create again to retry.",
  });
}

export function definitiveCloudCreateError(error: unknown): error is ControlPlaneError {
  return error instanceof ControlPlaneError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

// Create and its composer unmount when the optimistic chat opens.
const restoredConfigurations = new Map<string, {
  revision: number;
  generation: number;
  configuration: DispatcherComposerConfiguration;
}>();

export function restoredCloudCreateConfiguration(key: string | null) {
  if (!key) return;
  const restored = restoredConfigurations.get(key);
  if (restored?.generation === getOrganizationStoreGeneration() &&
      restored.revision === createComposerDrafts.get(key)?.revision) return restored.configuration;
}

createComposerDrafts.subscribe(key => restoredConfigurations.delete(key));

export function watchCloudCreateOutcome({
  target, repository, chatId, payload, projectId,
}: {
  target: CloudWorkspaceTarget;
  repository: string;
  chatId?: string;
  payload?: DispatcherCreatePayload;
  projectId?: string | null;
}) {
  const generation = getOrganizationStoreGeneration(), catalog = cloudCatalogGeneration();
  const folder = cloudWorkspaceKey(target);
  const submitted = payload?.draft;
  const saved = submitted && createComposerDrafts.get(submitted.key);
  const snapshot = saved?.revision === submitted?.revision ? saved?.draft : undefined;
  const releaseSources = registerAttachmentSourceOwner(() => snapshot);
  const currentAccount = () => generation === getOrganizationStoreGeneration() && catalog === cloudCatalogGeneration();

  let settled = false;
  const settle = () => {
    if (settled) return;
    const document = cloudWorkspaceDocument(target);
    if (currentAccount() && document && ["provisioning", "waking", "setting_up"].includes(document.status)) return;
    settled = true;
    off();
    try {
      if (!currentAccount() || !document || !["failed", "error"].includes(document.status)) return;
      // The catalog may skip the ready row. A restartable workspace still owns its chat.
      if (document.capabilities?.canStart || document.capabilities?.recoverable) return;
      const state = useWorkspaceStore.getState();
      const activeOwner = getActiveCloudOrganizationIdSnapshot() === target.organizationId;
      const showingFailedWorkspace = activeOwner && state.activePage === "workspace" && selectActiveFolder(state) === folder;
      const chatDraft = chatId ? getLiveChatDraft(chatId) ?? state.chatComposerDrafts[chatId] : undefined;
      const draft = chatDraft && composerDraftHasPayload(chatDraft) ? { ...snapshot, ...chatDraft } : snapshot;
      if (submitted && draft && payload) {
        const existing = createComposerDrafts.get(submitted.key);
        if (existing && existing.revision !== submitted.revision) {
          if (activeOwner) showCloudCreateFailure(repository, {
            message: "Another Create draft is open for this project. The failed workspace still has your previous prompt.",
          });
          return;
        }
        try {
          const restored = createComposerDrafts.set(submitted.key, draft);
          if (!restored || !createComposerDrafts.flush()) throw new Error("Create draft was not saved");
          const { selection, effort, fast, permissionMode, lastModeId } = payload;
          restoredConfigurations.set(submitted.key, { revision: restored.revision, generation,
            configuration: { selection, effort, fast, permissionMode, lastModeId } });
        } catch {
          // The chat draft still owns the prompt if the Create store cannot take it back.
          if (activeOwner) showCloudCreateFailure(repository, { message: "Couldn't restore the Create draft on this device. Your prompt is still in the chat." });
          return;
        }
      }
      clearWorkspaceSettling(folder);
      if (showingFailedWorkspace) {
        rememberCreatePlacement("cloud");
        state.dispatch({ type: "OPEN_CREATE_PAGE", projectId: projectId ?? null, clearWorkspaceTarget: true });
      }
      for (const chat of state.chats) {
        if (chat.folder === folder) useSessionsStore.getState().removeSession(chat.id);
      }
      state.dispatch({ type: "PRUNE_CLOUD_WORKSPACES", folders: [folder] });
      if (activeOwner) showCloudCreateFailure(repository, document.error ?? {});
      void manageCloudWorkspace(target, "delete").catch(() => {
        if (currentAccount()) void manageCloudWorkspace(target, "delete").catch(() => {});
      });
    } finally {
      releaseSources();
    }
  };
  const off = subscribeCloudWorkspaces(settle);
  // The caller opens the chat and consumes the draft in the same turn. The
  // catalog may already contain a terminal receipt by then.
  queueMicrotask(settle);
}
