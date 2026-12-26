import { toast } from "../../shared/ui/primitives/elements";
import { registerAttachmentSourceOwner } from "../../features/agent/attachment-source-retention";
import { getLiveChatDraft, setLiveChatDraft } from "../../features/agent/composer-live-drafts";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { ControlPlaneError } from "../../features/team/control-plane";
import { getActiveCloudOrganizationIdSnapshot, getOrganizationStoreGeneration } from "../../features/team/team-store";
import { cloudWorkspaceKey, type CloudWorkspaceTarget } from "../../platform/bridge/cloud-workspace-key";
import { cloudCatalogGeneration, cloudWorkspaceDocument, manageCloudWorkspace, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { composerDraftHasPayload, joinComposerDrafts } from "../../state/composer-draft-payload";
import { parkedTurnDraft } from "../../state/parked-turns";
import type { ComposerDraft } from "../../state/store";
import { createComposerDrafts, pendingCreateComposerDraftKey } from "../../state/create-composer-drafts";
import { clearWorkspaceSettling } from "../../state/pending-workspaces";
import { selectActiveFolder, useWorkspaceStore } from "../../state/workspace-store";
import { forgetSectionWorkspaces, type OwnSectionId } from "../../state/sidebar-sections";
import { rememberCreatePlacement } from "./create-placement";
import { chooseCreateSection, restoreCreateSection } from "./create-section";
import type { DispatcherComposerConfiguration, DispatcherCreatePayload } from "./dispatcher-composer";

export function showCloudCreateFailure(
  repository: string,
  error: { code?: string; message?: string },
  workspaceId?: string,
  action?: { label: string; onClick: () => void },
) {
  const id = cloudCreateFailureToastId(workspaceId ?? repository);
  toast.error("Couldn't confirm cloud workspace creation", {
    id,
    description: error.code === "repository_branch_not_found"
      ? "The base branch no longer exists on GitHub, so choose another branch and press Create again."
      : error.message ?? "Press Create again to retry.",
    action,
  });
}

export function cloudCreateFailureToastId(scope: string) {
  return `cloud-create-failure:${getActiveCloudOrganizationIdSnapshot()}:${scope}`;
}

const createValidationCodes = new Set([
  "invalid_request", "repository_empty", "repository_branch_not_found", "repository_branch_required",
  "repository_not_installed", "repository_not_in_project", "github_repository_changed", "cloud_source_review_required",
]);

export function rejectedCloudCreateInput(error: unknown): boolean {
  return error instanceof ControlPlaneError && error.status >= 400 && error.status < 500 &&
    createValidationCodes.has(error.code);
}

interface CloudCreateRecovery {
  revision: number;
  generation: number;
  configuration?: DispatcherComposerConfiguration;
  confirmVisible: () => void;
}

const recoveries = new Map<string, CloudCreateRecovery>();
const recoveryListeners = new Set<() => void>();
let visibleCreateDraft: { key: string | null } | undefined;

export function registerVisibleCreateDraft(key: string | null) {
  const surface = { key };
  visibleCreateDraft = surface;
  return () => {
    if (visibleCreateDraft === surface) visibleCreateDraft = undefined;
  };
}

export function subscribeCloudCreateRecovery(listener: () => void) {
  recoveryListeners.add(listener);
  return () => { recoveryListeners.delete(listener); };
}

export function getCloudCreateRecovery(key: string | null) {
  if (!key) return;
  const restored = recoveries.get(key);
  if (restored?.generation === getOrganizationStoreGeneration() &&
      restored.revision === createComposerDrafts.get(key)?.revision) return restored;
}

createComposerDrafts.subscribe(key => {
  if (recoveries.delete(key)) for (const listener of recoveryListeners) listener();
});

export function watchCloudCreateOutcome({
  target, repository, chatId, repoRoot, payload, emptyDraftKey, projectId, sectionId = null, backgroundOrganization,
}: {
  target: CloudWorkspaceTarget;
  repository: string;
  chatId?: string;
  repoRoot?: string;
  payload?: DispatcherCreatePayload;
  emptyDraftKey?: string;
  projectId?: string | null;
  /** The section Create was given: it comes back with the page. */
  sectionId?: OwnSectionId | null;
  backgroundOrganization?: string;
}) {
  const generation = getOrganizationStoreGeneration(), catalog = cloudCatalogGeneration();
  const folder = cloudWorkspaceKey(target);
  const submitted = payload?.draft;
  const draftKey = submitted?.key ?? emptyDraftKey;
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
      if (!currentAccount() || !document) return;
      if (backgroundOrganization && ["ready", "busy"].includes(document.status)) {
        toast.success(`Cloud workspace created in ${backgroundOrganization}`, {
          description: "Open it from that organization to continue. Your prompt is still in Create.",
        });
        return;
      }
      if (!["failed", "error"].includes(document.status)) return;
      // The catalog may skip the ready row. A restartable workspace still owns its chat.
      if (document.capabilities?.canStart || document.capabilities?.recoverable) return;
      const state = useWorkspaceStore.getState();
      const activeOwner = getActiveCloudOrganizationIdSnapshot() === target.organizationId;
      const showingFailedWorkspace = activeOwner && state.activePage === "workspace" && selectActiveFolder(state) === folder;
      const readChatDraft = () => chatId ? getLiveChatDraft(chatId) ?? useWorkspaceStore.getState().chatComposerDrafts[chatId] : undefined;
      // The prompt waits as the chat's first parked row; later rows and anything
      // typed since follow it, in order.
      const chatDraft = [...(chatId ? state.parkedTurns[chatId] ?? [] : []).map(parkedTurnDraft), readChatDraft()]
        .reduce<ComposerDraft | undefined>(joinComposerDrafts, undefined);
      const draft = chatDraft && composerDraftHasPayload(chatDraft) ? { ...snapshot, ...chatDraft } : snapshot;
      const failure = document.error ?? {};
      const openChat = () => {
        if (!currentAccount() || getActiveCloudOrganizationIdSnapshot() !== target.organizationId) return;
        const current = useWorkspaceStore.getState();
        const chat = current.chats.find(chat => chat.id === chatId && chat.folder === folder);
        if (chat) current.dispatch({ type: "OPEN_WORKSPACE", folder, repoRoot: repoRoot ?? folder, chatId: chat.id });
      };
      const retained = (message: string) => {
        if (activeOwner) showCloudCreateFailure(repository, { message }, target.workspaceId,
          chatId ? { label: "Open failed chat", onClick: openChat } : undefined);
      };
      const removeFailedWorkspace = () => {
        const current = useWorkspaceStore.getState();
        for (const chat of current.chats) {
          if (chat.folder !== folder) continue;
          useSessionsStore.getState().removeSession(chat.id);
          if (getLiveChatDraft(chat.id)) setLiveChatDraft(chat.id, null);
        }
        current.dispatch({ type: "PRUNE_CLOUD_WORKSPACES", folders: [folder] });
        forgetSectionWorkspaces([folder]);
        if (activeOwner) showCloudCreateFailure(repository, failure, target.workspaceId);
        void manageCloudWorkspace(target, "delete").catch(() => {
          if (currentAccount()) void manageCloudWorkspace(target, "delete").catch(() => {});
        });
      };
      clearWorkspaceSettling(folder);
      if (draftKey && draft) {
        const existing = createComposerDrafts.get(draftKey);
        const pendingKey = pendingCreateComposerDraftKey(draftKey);
        if ((existing && existing.revision !== submitted?.revision) || (pendingKey && createComposerDrafts.get(pendingKey))) {
          retained(submitted
            ? "Another Create draft is open for this project. Your prompt is still in the failed chat."
            : "Your edits are still in the failed chat.");
          return;
        }
        if (!activeOwner || (!showingFailedWorkspace && state.activePage !== "create")) {
          retained(submitted ? "Your prompt is still in the failed chat." : "Your edits are still in the failed chat.");
          return;
        }
        try {
          const restored = createComposerDrafts.set(draftKey, draft);
          if (!restored || !createComposerDrafts.flush()) throw new Error("Create draft was not saved");
          const showingAnotherDraft = !showingFailedWorkspace && visibleCreateDraft != null && visibleCreateDraft.key !== draftKey;
          let confirmed = showingAnotherDraft;
          const navigationVersion = state.navigationVersion;
          recoveries.set(draftKey, {
            revision: restored.revision, generation, configuration: payload,
            confirmVisible: () => {
              const now = useWorkspaceStore.getState();
              if (confirmed || !currentAccount() || getActiveCloudOrganizationIdSnapshot() !== target.organizationId ||
                  now.activePage !== "create" || createComposerDrafts.get(draftKey)?.revision !== restored.revision) return;
              // If the user left Create before it loaded, its old recovery
              // must never delete edits they could have since made in chat.
              if (now.navigationVersion !== (showingFailedWorkspace ? (navigationVersion ?? 0) + 1 : navigationVersion)) return;
              confirmed = true;
              removeFailedWorkspace();
            },
          });
          if (showingAnotherDraft) {
            removeFailedWorkspace();
            return;
          }
          // Its prompt is back in Create, which may be on screen already.
          if (!showingFailedWorkspace) restoreCreateSection(sectionId);
        } catch {
          retained("Couldn't restore the Create draft on this device. Your prompt is still in the failed chat.");
          return;
        }
        retained("Your prompt is still in the failed chat while Create loads.");
        if (showingFailedWorkspace) {
          rememberCreatePlacement("cloud");
          chooseCreateSection(sectionId);
          state.dispatch({ type: "OPEN_CREATE_PAGE", projectId: projectId ?? null, clearWorkspaceTarget: true });
        }
        for (const listener of recoveryListeners) listener();
      } else if (draft) {
        retained("Your prompt is still in the failed chat.");
      } else {
        if (showingFailedWorkspace) {
          rememberCreatePlacement("cloud");
          chooseCreateSection(sectionId);
          state.dispatch({ type: "OPEN_CREATE_PAGE", projectId: projectId ?? null, clearWorkspaceTarget: true });
        }
        removeFailedWorkspace();
      }
    } finally {
      releaseSources();
    }
  };
  const off = subscribeCloudWorkspaces(settle);
  // The caller opens the chat and consumes the draft in the same turn. The
  // catalog may already contain a terminal receipt by then.
  queueMicrotask(settle);
}
