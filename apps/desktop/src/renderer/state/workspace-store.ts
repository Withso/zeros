import { workspaceWork } from "./create-draft-notes";
import { create } from "zustand";
import { bindActiveWorkspaceFolder } from "./active-workspace-folder";
import { buildDirectFileOpenAction } from "../shell/workbench/direct-file-open";
import { isRunSessionId } from "../platform/workspace-run-identity";
import {
  openTerminalTab,
  reconcileTerminalTabs,
  terminalTabNeighbor,
  visibleWorkbenchTabs,
  type OpenTerminalIntent,
} from "../shell/workbench/terminal-tabs";

import { loadAiSettings } from "../shared/lib/openai";
import { normalizeChatPermissionMode } from "./chat-permission";
import { agentFamily } from "../features/agent/model-catalog";
import { legacySelectedModel } from "../features/agent/legacy-default-models";
import { samePersistedChat } from "./chat-reconciliation";
import {
  loadCachedChatsForBoot,
  readSavedChats,
  loadLegacyActiveChatId,
} from "./chat-boot-cache";
import { cloudFolderForChatId, resolveBootActiveChatId } from "./boot-active-chat";
import { cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "../platform/bridge/cloud-workspace-key";
import { isRemoteChatRow, isRemoteDestinationValue, remoteFolderForChatId } from "./remote-destination";
import { onNewRemoteChatsChange } from "./remote-new-chats";
import { rememberRemotePlaces, restoredRemoteChats } from "./remote-workspace-catalog";
import type { Workspace as GitWorkspace, WorkspaceRepository } from "../platform/git";
import { selectedRepository } from "./workspace-repositories";
import { setSetting } from "../platform/settings";
import { ACTIVE_CHAT_KEY } from "./chats-local-cache";
import {
  blankFixedFilesTab,
  chatIdsHostedBy,
  createSideChatTab,
  loadScopes,
  saveScopes,
  defaultScopeFor,
  defaultTabs,
  migrateDesignPresentation,
  MAX_PERSISTED_WORKBENCH_SCOPES,
  orderWorkbenchTabs,
  recordRecentBrowser,
  type WorkbenchTab,
  type WorkbenchScopeState,
} from "../shell/workbench/tab-model";
import {
  loadPersistedUiState,
  schedulePersistUiState,
} from "./persist-ui-state";
import { savedCloudPlaces, withCloudPlaces } from "./saved-cloud-places";
import {
  loadPersistedDrafts,
  persistDraftsNow,
  recoverPendingAutoSend,
  schedulePersistDrafts,
} from "./persist-composer-drafts";
import { composerDraftHasPayload } from "./composer-draft-payload";
import { MAX_PARKED_TURNS, newParkedTurnId } from "./parked-turns";
import { subscribeToLiveChatDrafts, liveChatDraftEntries } from "../features/agent/composer-live-drafts";
import { liveEditDraftEntries, subscribeToLiveEditDrafts, pruneLiveEditDrafts } from "../features/agent/edit-live-drafts";
import { subscribeToLiveQueuedEdits, withLiveQueuedEdits } from "../features/agent/live-queued-edits";
import { onNativeBeforeQuit } from "../platform/runtime";
import { discardAttachmentSources, onAttachmentSourceConfirmed, startAttachmentSourceMaintenance } from "../features/agent/attachment-sources";
import { localQueueJournal } from "../features/agent/local-queue-journal";
import { collectAttachmentSourceIds } from "@zeros/protocol/attachment-policy";
import "./create-composer-drafts";
import { forgetFreshLocalChat, markFreshLocalChat } from "../features/agent/fresh-local-chats";
import { forgetFreshCloudChat, markFreshCloudChat } from "../features/agent/fresh-cloud-chats";
import { forgetSideChatSeed, hasLegacySideChatTitle, rememberSideChatIds } from "../features/agent/side-chat-seeds";
import { localTranscriptCache, cloudTranscriptCache } from "./local-transcript-cache";
import { retainCloudTranscriptSummaries } from "../features/agent/chat-transcript-summaries-cache";
import { loadProjects, normalizeProjectRoot } from "./projects-store";
import { peekLiveWorkspaceUnion } from "./use-projects";
import { noteChatsDeleted } from "./deleted-chats";
import { pruneOrganizationDestinations } from "./organization-destination-cache";
import { getActiveTeamId } from "../features/team/active-team";
import { getKnownPersonalOrganizationIds } from "../features/team/organization-membership-history";
import { PERSONAL_ORGANIZATION_ID } from "../features/team/personal-organization";
import {
  findProjectForFolder,
  findWorkspaceForFolder,
  folderIsOwnedByProject,
  folderIsWithinRoot,
} from "./workspace-resolution";
import {
  DEFAULT_WORKSPACE_LIST_FILTER,
  parseWorkspaceListFilter,
  workspaceListFilterForOpenedRepo,
  workspaceListFilterProjectId,
  type WorkspaceListFilter,
} from "./workspace-list-filter";
import type {
  AiSettings,
  AppView,
  BrowserPickerSelection,
  ChatThread,
  ComposerDraft,
  ParkedTurn,
  EditDraftStash,
  QueuedEdit,
  HomePage,
  PendingChatSubmission,
  PendingComposerAppend,
  ProjectConnection,
  RepoPageView,
  WorkspacePage,
  WorkspaceState,
} from "./store";

/** Normalize persisted permissions and freeze legacy implicit model identities
 *  as chats enter from disk / cross-device sync. Preserve the same object when
 *  already current, so unchanged chats keep referential identity. */
function migratePersistedChat(c: ChatThread, previous?: ChatThread): ChatThread {
  const norm = normalizeChatPermissionMode(c.permissionMode);
  const priorAgentId = c.agentId ?? c.agentName;
  const family = agentFamily(priorAgentId);
  // Existing null-model rows used the prior catalog fallback. Stamp it at the
  // persistence boundary so a default-policy update affects only new chats.
  // Revalidation keeps this exact chat's confirmed model, never another owner's.
  const model = c.model ?? (c.kind !== "terminal" && family
    ? previous?.folder === c.folder && agentFamily(previous.agentId ?? previous.agentName) === family && previous.model
      ? previous.model
      : legacySelectedModel(priorAgentId)
    : null);
  const migrated = norm === c.permissionMode && model === c.model ? c : { ...c, model, permissionMode: norm };
  return previous && samePersistedChat(previous, migrated) ? previous : migrated;
}

export type Action =
  | {
      type: "SET_BROWSER_PICKER_SELECTION";
      selection: BrowserPickerSelection | null;
    }
  | { type: "SET_ACTIVE_PAGE"; page: WorkspacePage }
  | { type: "RETURN_FROM_SETTINGS" }
  | { type: "SET_WORKSPACE_LIST_FILTER"; filter: WorkspaceListFilter }
  | {
      type: "RECORD_WORKSPACE_ACTIVITY";
      folder: string;
      /** Deterministic test/import seam. Ordinary callers use the monotonic
       * renderer clock by omitting this. */
      at?: number;
    }
  | {
      type: "OPEN_CREATE_PAGE";
      projectId?: string | null;
      /** Used when the last visible workspace was removed. */
      clearWorkspaceTarget?: boolean;
    }
  /** Return to Home's last complete destination in one store snapshot. */
  | { type: "OPEN_HOME" }
  | { type: "OPEN_LOCAL_LINK"; workspace: import("../platform/git").Workspace; folder: string; chat: ChatThread | null }
  | { type: "ACTIVATE_LOCAL_LINK"; folder: string }
  // A workspace click changes route + chat/scope as one store snapshot. This
  // prevents subscribers from observing the new page with the previous
  // workspace's chat between two dispatches.
  | {
      type: "OPEN_WORKSPACE";
      folder: string;
      repoRoot: string;
      chatId: string | null;
      localLinkNavigation?: WorkspaceState["localLinkNavigation"];
      /** Cold remembered target: suppress destructive/default work until the
       * exact repository workspace snapshot confirms it. */
      validationPending?: boolean;
      chatHydrationPending?: boolean;
      linkedChatId?: string;
      /** Repoint the active workspace without leaving the current page, so removing
       *  it from a full-window Home page keeps the user there. */
      preservePage?: boolean;
      /** Explicit filter transition for a repository-picker navigation. */
      workspaceListFilter?: WorkspaceListFilter;
    }
  | { type: "CONFIRM_WORKSPACE_TARGET"; folder: string }
  | { type: "CANCEL_LINKED_CHAT"; id: string }
  /** Clear a disappearing workspace before destructive owner teardown. */
  | { type: "CLEAR_WORKSPACE_TARGET" }
  // One action, so activePage is never "repo" while activeRepoId still names the
  // previous repo.
  | {
      type: "OPEN_REPO_PAGE";
      projectId: string;
      /** Explicit deep-link view; omitted means restore this repo's memory. */
      view?: RepoPageView;
      /** Publish a repository-filter fallback with its destination. */
      workspaceListFilter?: WorkspaceListFilter;
    }
  | {
      type: "SET_REPO_PAGE_VIEW";
      projectId: string;
      view: RepoPageView;
    }
  /** Remember a workspace's current repository; null returns it to its first. */
  | {
      type: "SET_CURRENT_REPOSITORY";
      workspaceId: string;
      repository: string | null;
    }
  | {
      type: "REMOVE_REPO_UI_STATE";
      projectId: string;
      repoRoot: string;
      workspaceFolders?: string[];
      retainedRoots?: string[];
    }
  | {
      type: "REMOVE_WORKSPACE_UI_STATE";
      folder: string;
      repoRoot: string;
    }
  /** A confirmed restore had to use a new path. Move every folder-owned
   * selection and chat in the same store transition as the destination. */
  | {
      type: "MOVE_WORKSPACE_UI_STATE";
      fromFolder: string;
      toFolder: string;
      repoRoot: string;
    }
  | { type: "SET_LOADING"; loading: boolean }
  | { type: "SET_VIEW"; view: AppView }
  | { type: "CONNECT_PROJECT"; project: ProjectConnection }
  | {
      type: "UPDATE_PROJECT_STATUS";
      status: ProjectConnection["status"];
      errorMessage?: string;
    }
  | { type: "DISCONNECT_PROJECT" }
  | { type: "SET_AI_SETTINGS"; settings: AiSettings }
  | { type: "HYDRATE_CHATS"; chats: ChatThread[]; activeChatId: string | null; confirmedCloudWorkspaces?: readonly string[]; confirmedLocalChats?: boolean;
      /** Chats in the list that their engine has deleted. */
      deletedChatIds?: readonly string[] }
  | { type: "MERGE_CHATS"; chats: ChatThread[] }
  | { type: "REVALIDATE_CLOUD_CHATS" }
  | { type: "PRUNE_CLOUD_WORKSPACES"; folders: readonly string[] }
  | {
      type: "ADD_CHAT";
      chat: ChatThread;
      /** Creation deep link: publish the workspace route with the new chat. */
      openWorkspace?: {
        repoRoot: string;
        /** The announced worktree is exact but not published by the engine yet. */
        validationPending?: boolean;
      };
      /** True only for an explicit user-created tab/workspace. Automatic
       * default-chat repair must leave Active ordering untouched. */
      recordWorkspaceActivity?: boolean;
    }
  | { type: "SET_ACTIVE_CHAT"; id: string | null }
  /** Publish a side chat and its Workbench tab, focused, in one transition. */
  | {
      type: "OPEN_SIDE_CHAT";
      chat: ChatThread;
      /** A side chat this one replaces (/clear, a model switch): its tab now shows this chat. */
      replaceChatId?: string;
      recordWorkspaceActivity?: boolean;
    }
  | { type: "DELETE_CHAT"; id: string }
  | { type: "ARCHIVE_CHAT"; id: string }
  | { type: "UNARCHIVE_CHAT"; id: string }
  | { type: "UPDATE_CHAT_TITLE"; id: string; title: string }
  /** Compare-and-swap rename for the background AI chat-title call: applies
   *  only while the chat still shows `expectedTitle` (the snippet the call
   *  raced), so a manual rename in the meantime always wins. */
  | {
      type: "UPDATE_CHAT_TITLE_IF";
      id: string;
      title: string;
      expectedTitle: string;
    }
  | {
      type: "UPDATE_CHAT_SETTINGS";
      id: string;
      updates: Partial<
        Pick<
          ChatThread,
          | "model"
          | "effort"
          | "fast"
          | "speed"
          | "additionalDirectories"
          | "permissionMode"
          | "lastModeId"
          | "prePlanModeId"
          | "agentId"
          | "agentName"
          | "sessionId"
          | "providerBinding"
          | "providerMetadata"
          | "sourceChatId"
          | "folder"
        >
      >;
    }
  | { type: "TOUCH_CHAT"; id: string }
  | { type: "SET_CHAT_COMPOSER_MODE"; id: string; folder: string; mode: "code" | "design"; revision: number }
  | { type: "TOGGLE_PIN_CHAT"; id: string }
  | { type: "SET_CHAT_DRAFT"; chatId: string; draft: ComposerDraft }
  | { type: "CLEAR_CHAT_DRAFT"; chatId: string }
  | {
      type: "SET_EDIT_DRAFT";
      chatId: string;
      messageId: string;
      stash: EditDraftStash;
    }
  | { type: "CLEAR_EDIT_DRAFT"; chatId: string; messageId: string }
  | { type: "SET_QUEUED_EDIT"; chatId: string; edit: QueuedEdit }
  | { type: "CLEAR_QUEUED_EDIT"; chatId: string }
  | { type: "ENQUEUE_CHAT_SUBMISSION"; submission: PendingChatSubmission }
  | { type: "CONSUME_CHAT_SUBMISSION"; id: string }
  // Auto-send a new chat's first turn once its session is ready. Unlike
  // ENQUEUE_CHAT_SUBMISSION, the turn keeps its editor document, so inline
  // mentions and attachments keep full fidelity. The chat's composer draft, if
  // it has one and no rows wait yet, becomes the first parked row.
  | { type: "REQUEST_AUTO_SEND"; chatId: string }
  // Disarms only: the parked rows stay until they are sent or removed.
  | { type: "CONSUME_AUTO_SEND"; chatId: string }
  // Adds this exact message as the chat's last parked row and arms the chat.
  | { type: "PARK_TURN"; chatId: string; turn: ParkedTurn }
  // This parked row was sent, deleted or returned to the composer. The last
  // row takes the arm with it.
  | { type: "CLEAR_PARKED_TURN"; chatId: string; id: string }
  | { type: "ENQUEUE_COMPOSER_APPEND"; append: PendingComposerAppend }
  | { type: "CONSUME_COMPOSER_APPEND"; id: string }
  | { type: "SET_NEW_AGENT_FOLDER"; folder: string | null }
  | { type: "BUMP_PROJECT_GENERATION" }
  | ({ type: "OPEN_WORKBENCH_TERMINAL"; scope: string } & OpenTerminalIntent)
  | {
      type: "RECONCILE_WORKBENCH_TERMINALS";
      scope: string;
      titles: Array<[string, string]>;
      sessionsReady: boolean;
      actionsReady: boolean;
    }
  | { type: "RESET_WORKBENCH_TABS"; firstPanel?: "files" | "terminal" }
  | { type: "MIGRATE_DESIGN_PRESENTATION"; scope: string; kind: "code" | "design" }
  | {
      type: "ADD_WORKBENCH_TAB";
      tab: WorkbenchTab;
      activate?: boolean;
      /** Exact owner for delayed/background opens. Omitted for active UI. */
      scope?: string;
    }
  | { type: "REMOVE_WORKBENCH_TAB"; id: string; scope?: string }
  | {
      type: "CLOSE_WORKBENCH_FILE_IF_MATCHES";
      id: string;
      path: string;
      /** The worktree where the delayed close was scheduled. */
      scope: string;
    }
  | { type: "ACTIVATE_WORKBENCH_TAB"; id: string; scope?: string }
  | { type: "REORDER_WORKBENCH_TABS"; ids: string[] }
  | {
      type: "UPDATE_WORKBENCH_TAB";
      id: string;
      updates: Partial<Omit<WorkbenchTab, "id" | "type">>;
      /** Explicit persisted scope for retained Browser surfaces. Omitted by
       * ordinary active-workspace controls. */
      scope?: string;
    }
  | {
      /** Consume an explicit Changes request and open its source atomically. */
      type: "OPEN_REQUESTED_CHANGES_FILE";
      scope: string;
      id: string;
      /** Git-root-relative request, and the same file relative to the chat. */
      path: string;
      filePath: string;
    }
  | {
      /** Update a nested destination and focus its owning tab atomically. */
      type: "OPEN_WORKBENCH_TAB";
      id: string;
      updates?: Partial<Omit<WorkbenchTab, "id" | "type">>;
      scope?: string;
    }
  /** Reconcile an async discard with the File tabs in the workspace where the
   *  operation STARTED. `scope` is explicit so switching worktrees while git is
   *  running can never close/update a same-named file in the new workspace. */
  | {
      type: "RECONCILE_WORKBENCH_FILE_DISCARD";
      scope: string;
      path: string;
      outcome: "removed" | "reverted";
    };

// Type-guarded: a corrupt localStorage entry falls back to the defaults below.
const savedChats = readSavedChats(), savedUiState = loadPersistedUiState();
const cloudPlaces = savedCloudPlaces(savedChats, savedUiState, path => !!findProjectForFolder(path, loadProjects()));
const persistedUiState = withCloudPlaces(savedUiState, cloudPlaces, savedChats);

const persistedDrafts = loadPersistedDrafts();
const bootChats = [...loadCachedChatsForBoot().map(chat => migratePersistedChat(chat)), ...restoredRemoteChats()];
const persistedActiveChatId =
  "activeChatId" in persistedUiState
    ? (persistedUiState.activeChatId ?? null)
    : loadLegacyActiveChatId();
const bootActiveChatId = resolveBootActiveChatId(
  bootChats,
  persistedActiveChatId,
  {
    lastWorkspaceFolder: persistedUiState.lastWorkspaceFolder ?? null,
    activeChatByFolder: persistedUiState.activeChatByFolder ?? {},
    // Disk metadata is presentation, not proof that a missing Local chat was
    // deleted. ChatsPersistence validates against the engine after boot.
    confirmedLocalChats: false,
  },
);

const MAX_SCOPED_NAV_ENTRIES = 128;
const MAX_ACTIVE_CHAT_MEMORIES = 512;
const MAX_WORKSPACE_ACTIVITY_MEMORIES = 512;

/** Write one scoped navigation value without allowing persisted maps to grow
 * forever. A touched key moves to the tail, making eviction MRU-like. */
function setBoundedRecord<T>(
  record: Record<string, T>,
  key: string,
  value: T,
  limit = MAX_SCOPED_NAV_ENTRIES,
): Record<string, T> {
  if (record[key] === value && Object.keys(record).length <= limit) {
    return record;
  }
  const next = { ...record };
  delete next[key];
  next[key] = value;
  const keys = Object.keys(next);
  for (let index = 0; index < keys.length - limit; index += 1) {
    delete next[keys[index]];
  }
  return next;
}

function nextWorkspaceActivityRecord(
  record: Record<string, number>,
  rawFolder: string,
  explicitAt?: number,
): Record<string, number> {
  const folder = rawFolder.trim();
  if (!folder || folder === "__ambient__") return record;
  const supplied =
    typeof explicitAt === "number" &&
    Number.isFinite(explicitAt) &&
    explicitAt >= 0
      ? explicitAt
      : null;
  // Date.now can repeat for two rapid actions. A strictly increasing fallback
  // guarantees that the second workspace visibly reaches the first slot.
  const at =
    supplied ??
    Math.max(Date.now(), ...Object.values(record).map((value) => value + 1));
  return setBoundedRecord(record, folder, at, MAX_WORKSPACE_ACTIVITY_MEMORIES);
}

function removeRecordKey<T>(
  record: Record<string, T>,
  key: string,
): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** Edit stashes are keyed `${chatId}:${messageId}`; a cloud-scoped chat id
 * has exactly four colon-separated parts because its native id is encoded. */
export function editDraftChatId(key: string): string {
  return key.startsWith("cloud:") ? key.split(":").slice(0, 4).join(":") : key.slice(0, key.indexOf(":"));
}

function removeRecordKeysMatching<T>(
  record: Record<string, T>,
  matches: (key: string) => boolean,
): Record<string, T> {
  if (!Object.keys(record).some(matches)) return record;
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => !matches(key)),
  );
}

function moveRecordKeysMatching<T>(
  record: Record<string, T>,
  matches: (key: string) => boolean,
  move: (key: string) => string,
): Record<string, T> {
  const entries = Object.entries(record);
  if (!entries.some(([key]) => matches(key))) return record;
  const next: Record<string, T> = {};
  // Preserve an already-existing destination over stale state being moved into
  // it. A normal adapted restore targets a fresh sibling, so this is only the
  // conservative collision behavior.
  for (const [key, value] of entries) {
    if (!matches(key)) next[key] = value;
  }
  for (const [key, value] of entries) {
    if (!matches(key)) continue;
    const destination = move(key);
    if (!(destination in next)) next[destination] = value;
  }
  return next;
}

function setWorkbenchScope(
  record: WorkspaceState["workbenchByScope"],
  scope: string,
  value: WorkbenchScopeState,
): WorkspaceState["workbenchByScope"] {
  return setBoundedRecord(record, scope, value, MAX_PERSISTED_WORKBENCH_SCOPES);
}

/** Seed the new per-repository memory from the former global workspace value
 * on upgrade. The old field remains the boot/display fallback. */
function initialWorkspaceByRepoRoot(): Record<string, string> {
  const restored = persistedUiState.lastWorkspaceByRepoRoot ?? {};
  if (Object.keys(restored).length > 0) return restored;
  const folder = persistedUiState.lastWorkspaceFolder;
  if (!folder) return {};
  const project = findProjectForFolder(folder, loadProjects());
  return project ? { [project.repoRoot]: folder } : {};
}

/** A restored managed/adopted worktree may have been deleted while the app was
 * closed. Paint its last confirmed snapshot immediately, but suppress default
 * chat creation until the live exact-repository list validates the owner. Main
 * checkout folders are safe without that round trip. */
function initialPendingWorkspaceValidation(): string | null {
  if ((persistedUiState.activePage ?? "workspace") !== "workspace") return null;
  const activeChatFolder = bootActiveChatId
    ? bootChats.find((chat) => chat.id === bootActiveChatId)?.folder
    : null;
  const folder =
    activeChatFolder ||
    cloudFolderForChatId(bootActiveChatId) ||
    persistedUiState.newAgentFolder ||
    persistedUiState.lastWorkspaceFolder;
  if (!folder) return null;
  if (isCloudWorkspace(folder)) return folder;
  const project = findProjectForFolder(folder, loadProjects());
  if (!project || folderIsWithinRoot(folder, project.repoRoot)) return null;
  return folder;
}

/** Another computer's chats arrive with its own answer, never with a list of Local's or Cloud's. */
function initialPendingChatHydration(): string | null {
  const folder = bootChats.find(chat => chat.id === bootActiveChatId)?.folder ||
    cloudFolderForChatId(bootActiveChatId) ||
    persistedUiState.newAgentFolder || persistedUiState.lastWorkspaceFolder || null;
  return isRemoteDestinationValue(folder) ? null : folder;
}

/** Bounded so a long session never grows it without limit. */
function retireDraftChats(state: WorkspaceState, chatIds: readonly string[]): readonly string[] | undefined {
  if (!chatIds.length) return state.retiredDraftChatIds;
  return [...new Set([...(state.retiredDraftChatIds ?? []), ...chatIds])].slice(-500);
}

function deletedLocalChats(state: WorkspaceState, action: Extract<Action, { type: "HYDRATE_CHATS" }>): string[] {
  const deleted = new Set(action.deletedChatIds);
  return deleted.size === 0 ? [] : state.chats.filter(chat => deleted.has(chat.id) && !isCloudWorkspace(chat.folder)).map(chat => chat.id);
}

/** What was typed in these chats and not sent yet belongs to them. */
function withoutChatDrafts(state: WorkspaceState, chatIds: readonly string[]): Partial<WorkspaceState> {
  if (chatIds.length === 0) return {};
  const deleted = (chatId: string) => chatIds.includes(chatId);
  return {
    retiredDraftChatIds: retireDraftChats(state, chatIds),
    chatComposerDrafts: removeRecordKeysMatching(state.chatComposerDrafts, deleted),
    editComposerDrafts: removeRecordKeysMatching(state.editComposerDrafts, key => deleted(editDraftChatId(key))),
    queuedEdits: removeRecordKeysMatching(state.queuedEdits, deleted),
    pendingAutoSend: removeRecordKeysMatching(state.pendingAutoSend, deleted),
    parkedTurns: removeRecordKeysMatching(state.parkedTurns, deleted),
  };
}

const initialState: WorkspaceState = {
  currentView: "workspace",
  project: null,
  browserPickerSelection: null,
  activePage: persistedUiState.activePage ?? "workspace",
  settingsReturn: null,
  workspaceListFilter:
    persistedUiState.workspaceListFilter ?? DEFAULT_WORKSPACE_LIST_FILTER,
  workspaceActivityByFolder: persistedUiState.workspaceActivityByFolder ?? {},
  createWorkspaceProjectId: persistedUiState.createWorkspaceProjectId ?? null,
  lastHomePage: persistedUiState.lastHomePage ?? "dashboard",
  // persist-ui-state keeps this consistent with activePage: a "repo" page without
  // an id reads back as the Dashboard.
  activeRepoId: persistedUiState.activeRepoId ?? null,
  repoPageViewByProject: persistedUiState.repoPageViewByProject ?? {},
  currentRepositoryByWorkspace: persistedUiState.currentRepositoryByWorkspace ?? {},
  isLoading: false,
  aiSettings: loadAiSettings(),
  // SQLite stays authoritative and revalidates in ChatsPersistence; this snapshot
  // only keeps cold start from painting a null chat.
  chats: bootChats,
  activeChatId: bootActiveChatId,
  pendingChatSubmission: null,
  // A reload during workspace setup still sends the first turn the user was
  // shown; recoverPendingAutoSend drops stale or draftless arms.
  pendingAutoSend: recoverPendingAutoSend(persistedDrafts, Date.now()),
  parkedTurns: persistedDrafts.parked,
  pendingComposerAppend: null,
  // Restored so the Repository panel, topbar, tabs and EmptyComposer agree on the
  // workspace after a reload.
  newAgentFolder: persistedUiState.newAgentFolder ?? null,
  // Resolved before HYDRATE_CHATS, so the topbar and tabs never flash "No
  // workspace selected".
  lastWorkspaceFolder: persistedUiState.lastWorkspaceFolder ?? null,
  lastWorkspaceByRepoRoot: initialWorkspaceByRepoRoot(),
  pendingWorkspaceValidationFolder: initialPendingWorkspaceValidation(),
  pendingChatHydrationFolder: initialPendingChatHydration(),
  pendingLinkedChatId: null,
  activeChatByFolder: persistedUiState.activeChatByFolder ?? {},
  projectGeneration: 0,
  chatComposerDrafts: persistedDrafts.chats,
  editComposerDrafts: persistedDrafts.edits,
  queuedEdits: persistedDrafts.queuedEdits,
  workbenchByScope: moveRecordKeysMatching(loadScopes(), path => cloudPlaces.has(path), path => cloudPlaces.get(path)!.folder),
};

// Every surface resolves the active workspace through selectActiveFolder.
// `||`, not `??`: a legacy chat with `folder: ""` falls back to the last
// workspace instead of "No workspace selected".

/** The LIVE active-workspace folder: the active chat's folder, else the
 *  empty-composer scope. Null when neither is set. Used to decide what to
 *  remember (we never remember an empty/cleared context). */
export function selectLiveFolder(s: WorkspaceState): string | null {
  const activeChat = s.activeChatId
    ? (s.chats.find((c) => c.id === s.activeChatId) ?? null)
    : null;
  return activeChat?.folder || cloudFolderForChatId(s.activeChatId) || s.newAgentFolder || null;
}

/** The active-workspace folder for DISPLAY/resolution, with the persisted
 *  `lastWorkspaceFolder` as the final fallback so a fresh boot (chats not yet
 *  hydrated) still resolves the workspace the user left. */
export function selectActiveFolder(s: WorkspaceState): string | null {
  return selectLiveFolder(s) || s.lastWorkspaceFolder || null;
}

export function localWorkspaceOrganizationId(folder: string | null): string | null {
  const localOwner = folder && !isCloudWorkspace(folder)
    ? peekLiveWorkspaceUnion()
      .filter((workspace) =>
        workspace.placement !== "cloud" &&
        !isCloudWorkspace(workspace.path) &&
        folderIsWithinRoot(folder, workspace.path),
      )
      .sort((a, b) => normalizeProjectRoot(b.path).length - normalizeProjectRoot(a.path).length)[0]
    : null;
  const localOwnerId = localOwner?.organizationId;
  return localOwnerId && localOwnerId !== PERSONAL_ORGANIZATION_ID && !getKnownPersonalOrganizationIds().includes(localOwnerId)
    ? localOwnerId : null;
}

function captureSettingsReturn(
  state: WorkspaceState,
): NonNullable<WorkspaceState["settingsReturn"]> {
  const folder = selectActiveFolder(state);
  const localOwnerId = localWorkspaceOrganizationId(folder);
  return {
    page: state.activePage,
    chatId: state.activeChatId,
    folder,
    repoId: state.activeRepoId,
    organizationId: folder && isCloudWorkspace(folder)
      ? getActiveTeamId()
      : localOwnerId,
    validationFolder: state.pendingWorkspaceValidationFolder,
  };
}

/** Mirror the live folder into `lastWorkspaceFolder` so a reopen lands on the
 *  same workspace. Never clears it. An unchanged folder returns the same
 *  reference, preserving Zustand's Object.is no-op skip. */
function rememberActiveFolder(next: WorkspaceState): WorkspaceState {
  const live = selectLiveFolder(next);
  if (!live) return next;
  // Most streaming and draft updates keep the folder; bail before the
  // project-registry read.
  if (live === next.lastWorkspaceFolder) return next;
  const project = findProjectForFolder(live, loadProjects());
  return {
    ...next,
    lastWorkspaceFolder: live,
    lastWorkspaceByRepoRoot: project
      ? setBoundedRecord(next.lastWorkspaceByRepoRoot, project.repoRoot, live)
      : next.lastWorkspaceByRepoRoot,
  };
}

/** Absence of a saved selection is distinct from an existing root-bound chat.
 * Callers choose a managed worktree or the repository page for a fresh owner. */
export function selectLastWorkspaceFolderForRepo(
  s: WorkspaceState,
  repoRoot: string,
): string | null {
  return s.lastWorkspaceByRepoRoot[repoRoot] ?? null;
}

/** A workspace's current repository: its saved one while it is still one of the
 * workspace's repositories, else its first. */
export function selectCurrentRepository(s: WorkspaceState, workspace: GitWorkspace): WorkspaceRepository {
  return selectedRepository(workspace, s.currentRepositoryByWorkspace[workspace.id]);
}

/** Repository hub view with an independent default per project. */
export function selectRepoPageView(
  s: WorkspaceState,
  projectId: string,
): RepoPageView {
  return s.repoPageViewByProject[projectId] ?? "workspaces";
}

/** Remember the active destination for this exact repository. */
function rememberRepoPageView(
  state: WorkspaceState,
  projectId: string,
  view: RepoPageView,
): WorkspaceState {
  if (state.repoPageViewByProject[projectId] === view) return state;
  return {
    ...state,
    repoPageViewByProject: setBoundedRecord(
      state.repoPageViewByProject,
      projectId,
      view,
    ),
  };
}

/** Remember the chat the user was viewing per folder. `updatedAt` cannot stand
 *  in for it, because viewing a chat never bumps it. A null active chat keeps
 *  the prior memory; restore validates entries against live chats, and the map
 *  is bounded. A same-reference no-op return preserves Zustand's Object.is skip. */
function rememberActiveChatForFolder(next: WorkspaceState): WorkspaceState {
  const id = next.activeChatId;
  if (!id) return next;
  const folder = next.chats.find((c) => c.id === id)?.folder;
  if (!folder) return next;
  if (next.activeChatByFolder[folder] === id) return next;
  return {
    ...next,
    activeChatByFolder: setBoundedRecord(
      next.activeChatByFolder,
      folder,
      id,
      MAX_ACTIVE_CHAT_MEMORIES,
    ),
  };
}

/** The chat last viewed in `folder` if it is still live there, else null so the
 *  caller falls back to its default pick. */
export function selectActiveChatForFolder(
  s: WorkspaceState,
  folder: string | null,
): string | null {
  if (!folder) return null;
  const id = s.activeChatByFolder[folder];
  if (!id) return null;
  const chat = s.chats.find((c) => c.id === id);
  return chat && !chat.archived && chat.folder === folder ? id : null;
}

/** The most-recently-touched LIVE chat in `folder`, or null. Pure. */
export function selectMostRecentChatForFolder(
  s: WorkspaceState,
  folder: string | null,
): string | null {
  if (!folder) return null;
  let best: ChatThread | null = null;
  for (const c of s.chats) {
    if (c.archived || c.folder !== folder) continue;
    if (!best || (c.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = c;
  }
  return best?.id ?? null;
}

/** The chat to land on when a workspace comes into view: the last viewed one
 *  (validated), else the most recently touched live chat there, else null and
 *  the caller creates a default chat, because a workspace in view always has an
 *  active chat. Every restore path shares this so the pick cannot drift. */
export function selectChatToRestoreForFolder(
  s: WorkspaceState,
  folder: string | null,
): string | null {
  return (
    selectActiveChatForFolder(s, folder) ??
    selectMostRecentChatForFolder(s, folder)
  );
}

// Tabs are scoped per worktree folder. Switching worktrees reads another slice
// without a remount, so the terminal panel and resize state survive.

/** The key under which the ACTIVE worktree's tab slice lives — its folder path,
 *  or a sentinel for the ambient/no-folder scope. */
export function workbenchScopeKey(s: WorkspaceState): string {
  return workbenchScopeForFolder(selectActiveFolder(s));
}

/** Normalize a workspace folder into the same key used by workbenchScopeKey.
 *  Async file operations carry this key explicitly to avoid cross-worktree
 *  races after the active workspace changes. */
export function workbenchScopeForFolder(folder: string | null): string {
  if (!folder) return "__ambient__";
  return folder.replace(/\/+$/, "") || "/";
}

/** The ACTIVE worktree's workbench tab slice, or its cached default home tabs,
 *  before the user has touched tabs in this worktree. Returns a
 *  stable reference per scope, so the selector hooks below don't re-render on
 *  unrelated state changes. */
export function selectWorkbench(s: WorkspaceState): WorkbenchScopeState {
  const scope = workbenchScopeKey(s);
  return s.workbenchByScope[scope] ?? defaultScopeFor(scope);
}

/** Chats shown as side chat tabs in a workspace's Workbench, not its chat column. */
export function workbenchHostedChatIds(s: WorkspaceState, folder: string | null): ReadonlySet<string> {
  return chatIdsHostedBy(s.workbenchByScope[workbenchScopeForFolder(folder)]?.tabs);
}

/** Bring a side chat's Workbench tab forward when the chat is selected. */
function activateHostingTab(state: WorkspaceState, chatId: string | null): WorkspaceState {
  const folder = chatId ? state.chats.find((chat) => chat.id === chatId)?.folder : undefined;
  if (!folder) return state;
  const scope = workbenchScopeForFolder(folder);
  const cur = state.workbenchByScope[scope];
  const host = cur?.tabs.find((tab) => tab.type === "chat" && tab.chatId === chatId);
  if (!cur || !host || cur.activeId === host.id) return state;
  return {
    ...state,
    workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, { ...cur, activeId: host.id }),
  };
}

/** Remove one or more tabs while preserving the close-neighbor policy: if the
 *  active tab is removed, prefer the first survivor to its right, then the
 *  nearest survivor to its left. Shared by ordinary close, invariant repair,
 *  and discard of a path that may be open in duplicate tabs. */
function removeWorkbenchTabs(
  cur: WorkbenchScopeState,
  shouldRemove: (tab: WorkbenchTab) => boolean,
): WorkbenchScopeState {
  const removed = new Set(cur.tabs.filter(shouldRemove).map((t) => t.id));
  if (removed.size === 0) return cur;

  const tabs = cur.tabs.filter((t) => !removed.has(t.id));
  const activeTerminalPanelId = terminalTabNeighbor(
    tabs.filter((t) => t.terminalPlacement === "panel"),
    cur.tabs,
    cur.activeTerminalPanelId ?? null,
  );
  if (cur.tabs.some((t) => t.type === "terminal")) {
    return {
      ...cur,
      tabs,
      activeId: terminalTabNeighbor(
        visibleWorkbenchTabs(tabs),
        cur.tabs,
        cur.activeId,
      ),
      activeTerminalPanelId,
    };
  }
  if (!cur.activeId || !removed.has(cur.activeId)) {
    return { ...cur, tabs, activeId: cur.activeId };
  }

  const activeIndex = cur.tabs.findIndex((t) => t.id === cur.activeId);
  const right = cur.tabs.slice(activeIndex + 1).find((t) => !removed.has(t.id));
  const left = cur.tabs
    .slice(0, activeIndex)
    .reverse()
    .find((t) => !removed.has(t.id));
  return { ...cur, tabs, activeId: right?.id ?? left?.id ?? null };
}

/** Conversation-owned Browser tabs are durable descendants of the chat. A
 * delete must remove every copy atomically, including a stale copy left in a
 * moved workbench scope, while preserving unrelated scope references. */
function removeConversationBrowserTabs(
  record: WorkspaceState["workbenchByScope"],
  conversationId: string,
): WorkspaceState["workbenchByScope"] {
  let next = record;
  for (const [scope, value] of Object.entries(record)) {
    const cleaned = removeWorkbenchTabs(
      value,
      (tab) => tab.browserConversationId === conversationId || tab.chatId === conversationId,
    );
    if (cleaned === value) continue;
    if (next === record) next = { ...record };
    next[scope] = cleaned;
  }
  return next;
}

function retainBrowserTabsForConversations(
  record: WorkspaceState["workbenchByScope"],
  conversationIds: ReadonlySet<string>,
): WorkspaceState["workbenchByScope"] {
  let next = record;
  for (const [scope, value] of Object.entries(record)) {
    const cleaned = removeWorkbenchTabs(value, (tab) => {
      const owner = tab.browserConversationId ?? tab.chatId;
      return owner ? !conversationIds.has(owner) : false;
    });
    if (cleaned === value) continue;
    if (next === record) next = { ...record };
    next[scope] = cleaned;
  }
  return next;
}

export function nextChatUpdatedAt(chat: ChatThread, now = Date.now()): number {
  // Every local metadata writer must retain an optimistic edit's ordering,
  // including late title/session callbacks while the device clock is behind.
  return Math.max(now, Number.isFinite(chat.updatedAt) ? chat.updatedAt + 1 : 0);
}

function reducer(state: WorkspaceState, action: Action): WorkspaceState {
  switch (action.type) {
    case "SET_BROWSER_PICKER_SELECTION":
      return { ...state, browserPickerSelection: action.selection };
    case "SET_ACTIVE_PAGE":
      if (action.page === "settings") {
        const settingsReturn = state.activePage === "settings"
          ? state.settingsReturn
          : captureSettingsReturn(state);
        if (
          state.activePage === "settings" &&
          state.lastHomePage === "settings" &&
          state.pendingWorkspaceValidationFolder === null &&
          state.settingsReturn === settingsReturn
        ) {
          return state;
        }
        return {
          ...state,
          activePage: "settings",
          settingsReturn,
          lastHomePage: "settings",
          pendingWorkspaceValidationFolder: null,
        };
      }
      if (action.page === "workspace") {
        if (state.activePage === "workspace" && state.settingsReturn === null) return state;
        return { ...state, activePage: action.page, settingsReturn: null };
      }
      if (action.page === "create") {
        if (
          state.activePage === "create" &&
          state.pendingWorkspaceValidationFolder === null
        ) {
          return state;
        }
        return {
          ...state,
          activePage: "create",
          settingsReturn: null,
          pendingWorkspaceValidationFolder: null,
        };
      }
      if (action.page === "repo" && !state.activeRepoId) {
        return {
          ...state,
          activePage: "dashboard",
          settingsReturn: null,
          lastHomePage: "dashboard",
          pendingWorkspaceValidationFolder: null,
        };
      }
      if (
        state.activePage === action.page &&
        state.lastHomePage === action.page &&
        state.pendingWorkspaceValidationFolder === null
      ) {
        return state;
      }
      return {
        ...state,
        activePage: action.page,
        settingsReturn: null,
        lastHomePage: action.page as HomePage,
        pendingWorkspaceValidationFolder: null,
      };
    case "RETURN_FROM_SETTINGS": {
      if (state.activePage !== "settings") return state;
      const origin = state.settingsReturn;
      let page = origin?.page ?? "dashboard";
      if (page === "repo" && (!origin?.repoId || state.activeRepoId !== origin.repoId))
        page = "dashboard";
      if (
        page === "workspace" &&
        origin?.organizationId !== null &&
        origin?.organizationId !== undefined &&
        origin.organizationId !== getActiveTeamId()
      ) {
        page = "dashboard";
      }
      if (
        page === "workspace" &&
        (!origin?.folder ||
          state.activeChatId !== origin.chatId ||
          selectActiveFolder(state) !== origin.folder ||
          (origin.chatId && !state.chats.some((chat) => chat.id === origin.chatId)))
      ) {
        page = "dashboard";
      }
      // Settings suspends a prepared destination's validation. Returning to
      // that exact workspace resumes it; without it the chat column has no
      // presentable folder until the workspace row lands.
      return {
        ...state,
        activePage: page,
        settingsReturn: null,
        ...(page !== "workspace" && page !== "create" ? { lastHomePage: page } : {}),
        pendingWorkspaceValidationFolder:
          page === "workspace" && origin && origin.validationFolder === origin.folder
            ? origin.validationFolder
            : null,
      };
    }
    case "SET_WORKSPACE_LIST_FILTER": {
      const workspaceListFilter = parseWorkspaceListFilter(action.filter);
      return state.workspaceListFilter === workspaceListFilter
        ? state
        : { ...state, workspaceListFilter };
    }
    case "RECORD_WORKSPACE_ACTIVITY": {
      const workspaceActivityByFolder = nextWorkspaceActivityRecord(
        state.workspaceActivityByFolder,
        action.folder,
        action.at,
      );
      return workspaceActivityByFolder === state.workspaceActivityByFolder
        ? state
        : { ...state, workspaceActivityByFolder };
    }
    case "OPEN_CREATE_PAGE": {
      const createWorkspaceProjectId =
        action.projectId === undefined
          ? state.createWorkspaceProjectId
          : action.projectId;
      const clear = action.clearWorkspaceTarget === true;
      if (
        state.activePage === "create" &&
        state.createWorkspaceProjectId === createWorkspaceProjectId &&
        state.pendingWorkspaceValidationFolder === null &&
        (!clear ||
          (state.activeChatId === null &&
            state.newAgentFolder === null &&
            state.lastWorkspaceFolder === null))
      ) {
        return state;
      }
      return {
        ...state,
        activePage: "create",
        createWorkspaceProjectId,
        pendingWorkspaceValidationFolder: null,
        ...(clear
          ? {
              activeChatId: null,
              newAgentFolder: null,
              lastWorkspaceFolder: null,
            }
          : {}),
      };
    }
    case "OPEN_HOME": {
      const page =
        state.lastHomePage === "repo" && !state.activeRepoId
          ? "dashboard"
          : state.lastHomePage;
      if (
        state.activePage === page &&
        state.lastHomePage === page &&
        state.pendingWorkspaceValidationFolder === null
      ) {
        return state;
      }
      return {
        ...state,
        activePage: page,
        settingsReturn: page === "settings"
          ? state.activePage === "settings"
            ? state.settingsReturn
            : captureSettingsReturn(state)
          : null,
        lastHomePage: page,
        pendingWorkspaceValidationFolder: null,
      };
    }
    case "OPEN_LOCAL_LINK": {
      const next = action.chat ? reducer(state, { type: "MERGE_CHATS", chats: [action.chat] }) : state;
      return reducer(next, {
        type: "OPEN_WORKSPACE", folder: action.folder, repoRoot: action.workspace.repoRoot,
        chatId: action.chat?.id ?? null,
        localLinkNavigation: { workspace: action.workspace, folder: action.folder, passive: true },
      });
    }
    case "ACTIVATE_LOCAL_LINK": {
      const navigation = state.localLinkNavigation;
      if (!navigation?.passive || navigation.folder !== action.folder) return state;
      return { ...state, localLinkNavigation: { ...navigation, passive: false } };
    }
    case "OPEN_WORKSPACE": {
      const newAgentFolder = action.chatId ? null : action.folder;
      const pendingChatHydrationFolder = action.chatHydrationPending ||
        state.pendingChatHydrationFolder === action.folder ? action.folder : null;
      const pendingLinkedChatId = action.chatId === null && pendingChatHydrationFolder
        ? action.linkedChatId ?? null : null;
      const pendingWorkspaceValidationFolder = action.validationPending
        ? action.folder
        : null;
      const lastWorkspaceByRepoRoot = setBoundedRecord(
        state.lastWorkspaceByRepoRoot,
        action.repoRoot,
        action.folder,
      );
      const workspaceListFilter = action.workspaceListFilter
        ? parseWorkspaceListFilter(action.workspaceListFilter)
        : workspaceListFilterForOpenedRepo(
            state.workspaceListFilter,
            action.repoRoot,
            loadProjects(),
          );
      // A repoint keeps the current page; a normal open lands on the workspace.
      const nextActivePage = action.preservePage
        ? state.activePage
        : "workspace";
      if (
        state.activePage === nextActivePage &&
        state.activeChatId === action.chatId &&
        state.newAgentFolder === newAgentFolder &&
        state.lastWorkspaceFolder === action.folder &&
        state.lastWorkspaceByRepoRoot === lastWorkspaceByRepoRoot &&
        state.pendingWorkspaceValidationFolder ===
          pendingWorkspaceValidationFolder &&
        state.pendingChatHydrationFolder === pendingChatHydrationFolder &&
        state.pendingLinkedChatId === pendingLinkedChatId &&
        state.localLinkNavigation === action.localLinkNavigation &&
        state.workspaceListFilter === workspaceListFilter
      ) {
        return action.linkedChatId ? activateHostingTab(state, action.chatId) : state;
      }
      const opened = {
        ...state,
        activePage: nextActivePage,
        localLinkNavigation: action.localLinkNavigation,
        activeChatId: action.chatId,
        newAgentFolder,
        lastWorkspaceFolder: action.folder,
        lastWorkspaceByRepoRoot,
        workspaceListFilter,
        pendingWorkspaceValidationFolder,
        pendingChatHydrationFolder,
        pendingLinkedChatId,
      };
      return action.linkedChatId ? activateHostingTab(opened, action.chatId) : opened;
    }
    case "CANCEL_LINKED_CHAT":
      return state.pendingLinkedChatId === action.id ? { ...state, pendingLinkedChatId: null } : state;
    case "CONFIRM_WORKSPACE_TARGET":
      if (state.pendingWorkspaceValidationFolder !== action.folder ||
        (selectActiveFolder(state) !== action.folder && state.lastWorkspaceFolder !== action.folder)) return state;
      return { ...state, pendingWorkspaceValidationFolder: null };
    case "CLEAR_WORKSPACE_TARGET":
      if (
        state.activeChatId === null &&
        state.newAgentFolder === null &&
        state.lastWorkspaceFolder === null &&
        state.pendingWorkspaceValidationFolder === null &&
        state.pendingChatHydrationFolder === null
      ) {
        return state;
      }
      return {
        ...state,
        activeChatId: null,
        newAgentFolder: null,
        lastWorkspaceFolder: null,
        pendingWorkspaceValidationFolder: null,
        pendingChatHydrationFolder: null,
      };
    case "OPEN_REPO_PAGE": {
      const next = action.view
        ? rememberRepoPageView(state, action.projectId, action.view)
        : state;
      const workspaceListFilter =
        action.workspaceListFilter ?? state.workspaceListFilter;
      if (
        state.activePage === "repo" &&
        state.lastHomePage === "repo" &&
        state.activeRepoId === action.projectId &&
        state.pendingWorkspaceValidationFolder === null &&
        state.workspaceListFilter === workspaceListFilter &&
        state === next
      ) {
        return state;
      }
      return {
        ...next,
        activePage: "repo",
        lastHomePage: "repo",
        activeRepoId: action.projectId,
        workspaceListFilter,
        pendingWorkspaceValidationFolder: null,
      };
    }
    case "SET_REPO_PAGE_VIEW": {
      return rememberRepoPageView(state, action.projectId, action.view);
    }
    case "SET_CURRENT_REPOSITORY": {
      const repository = action.repository?.toLowerCase() ?? null;
      if ((state.currentRepositoryByWorkspace[action.workspaceId] ?? null) === repository) return state;
      return {
        ...state,
        currentRepositoryByWorkspace: repository
          ? setBoundedRecord(state.currentRepositoryByWorkspace, action.workspaceId, repository)
          : removeRecordKey(state.currentRepositoryByWorkspace, action.workspaceId),
      };
    }
    case "REMOVE_REPO_UI_STATE": {
      const removedFolders = [
        action.repoRoot,
        ...(action.workspaceFolders ?? []),
      ].filter(Boolean);
      const projects = loadProjects();
      const folderWasRemoved = (folder: string) =>
        folderIsOwnedByProject(
          folder,
          action.projectId,
          projects,
          removedFolders,
          action.retainedRoots,
        );
      pruneOrganizationDestinations(destination => folderWasRemoved(destination.folder));
      const removedActiveRepo = state.activeRepoId === action.projectId;
      const removedWorkspaceFilter =
        workspaceListFilterProjectId(state.workspaceListFilter) ===
        action.projectId;
      const repoPageViewByProject = removeRecordKey(
        state.repoPageViewByProject,
        action.projectId,
      );
      const lastWorkspaceByRepoRoot = removeRecordKey(
        state.lastWorkspaceByRepoRoot,
        action.repoRoot,
      );
      const removedVisibleRepo =
        removedActiveRepo && state.activePage === "repo";
      const activeChatFolder = state.activeChatId
        ? state.chats.find((chat) => chat.id === state.activeChatId)?.folder
        : null;
      const lastWorkspaceFolder =
        state.lastWorkspaceFolder && folderWasRemoved(state.lastWorkspaceFolder)
          ? null
          : state.lastWorkspaceFolder;
      return {
        ...state,
        activePage: removedVisibleRepo ? "dashboard" : state.activePage,
        lastHomePage:
          removedActiveRepo && state.lastHomePage === "repo"
            ? "dashboard"
            : state.lastHomePage,
        activeRepoId: removedActiveRepo ? null : state.activeRepoId,
        workspaceListFilter: removedWorkspaceFilter
          ? DEFAULT_WORKSPACE_LIST_FILTER
          : state.workspaceListFilter,
        createWorkspaceProjectId:
          state.createWorkspaceProjectId === action.projectId
            ? null
            : state.createWorkspaceProjectId,
        activeChatId:
          activeChatFolder && folderWasRemoved(activeChatFolder)
            ? null
            : state.activeChatId,
        repoPageViewByProject,
        lastWorkspaceByRepoRoot,
        lastWorkspaceFolder,
        newAgentFolder:
          state.newAgentFolder && folderWasRemoved(state.newAgentFolder)
            ? null
            : state.newAgentFolder,
        activeChatByFolder: removeRecordKeysMatching(
          state.activeChatByFolder,
          folderWasRemoved,
        ),
        workspaceActivityByFolder: removeRecordKeysMatching(
          state.workspaceActivityByFolder,
          folderWasRemoved,
        ),
        workbenchByScope: removeRecordKeysMatching(
          state.workbenchByScope,
          folderWasRemoved,
        ),
        pendingWorkspaceValidationFolder:
          state.pendingWorkspaceValidationFolder &&
          folderWasRemoved(state.pendingWorkspaceValidationFolder)
            ? null
            : state.pendingWorkspaceValidationFolder,
        pendingChatHydrationFolder:
          state.pendingChatHydrationFolder && folderWasRemoved(state.pendingChatHydrationFolder)
            ? null : state.pendingChatHydrationFolder,
      };
    }
    case "REMOVE_WORKSPACE_UI_STATE": {
      const projects = loadProjects();
      const project = findProjectForFolder(action.repoRoot, projects);
      const folderWasRemoved = (folder: string) =>
        folderIsWithinRoot(folder, action.folder) &&
        (!project ||
          folderIsOwnedByProject(folder, project.id, projects, [
            action.folder,
          ]));
      pruneOrganizationDestinations(destination => folderWasRemoved(destination.folder));
      const activeChatRemoved = state.activeChatId
        ? state.chats.some(
            (chat) =>
              chat.id === state.activeChatId && folderWasRemoved(chat.folder),
          )
        : false;
      const remembered = folderWasRemoved(
        state.lastWorkspaceByRepoRoot[action.repoRoot] ?? "",
      )
        ? setBoundedRecord(
            state.lastWorkspaceByRepoRoot,
            action.repoRoot,
            action.repoRoot,
          )
        : state.lastWorkspaceByRepoRoot;
      return {
        ...state,
        activeChatId: activeChatRemoved ? null : state.activeChatId,
        lastWorkspaceByRepoRoot: remembered,
        lastWorkspaceFolder:
          state.lastWorkspaceFolder &&
          folderWasRemoved(state.lastWorkspaceFolder)
            ? action.repoRoot
            : state.lastWorkspaceFolder,
        newAgentFolder:
          state.newAgentFolder && folderWasRemoved(state.newAgentFolder)
            ? null
            : state.newAgentFolder,
        activeChatByFolder: removeRecordKeysMatching(
          state.activeChatByFolder,
          folderWasRemoved,
        ),
        workspaceActivityByFolder: removeRecordKeysMatching(
          state.workspaceActivityByFolder,
          folderWasRemoved,
        ),
        workbenchByScope: removeRecordKeysMatching(
          state.workbenchByScope,
          folderWasRemoved,
        ),
        currentRepositoryByWorkspace: removeRecordKeysMatching(
          state.currentRepositoryByWorkspace,
          folderWasRemoved,
        ),
        pendingWorkspaceValidationFolder:
          state.pendingWorkspaceValidationFolder &&
          folderWasRemoved(state.pendingWorkspaceValidationFolder)
            ? null
            : state.pendingWorkspaceValidationFolder,
        pendingChatHydrationFolder:
          state.pendingChatHydrationFolder && folderWasRemoved(state.pendingChatHydrationFolder)
            ? null : state.pendingChatHydrationFolder,
      };
    }
    case "MOVE_WORKSPACE_UI_STATE": {
      if (
        !action.fromFolder ||
        !action.toFolder ||
        action.fromFolder === action.toFolder
      ) {
        return state;
      }
      const projects = loadProjects();
      const project = findProjectForFolder(action.repoRoot, projects);
      const belongsToMovedWorkspace = (folder: string) =>
        folderIsWithinRoot(folder, action.fromFolder) &&
        (!project ||
          folderIsOwnedByProject(folder, project.id, projects, [
            action.fromFolder,
          ]));
      const moveFolder = (folder: string) =>
        action.toFolder + folder.slice(action.fromFolder.length);
      const moveMaybe = (folder: string | null) =>
        folder && belongsToMovedWorkspace(folder) ? moveFolder(folder) : folder;
      const remembered = state.lastWorkspaceByRepoRoot[action.repoRoot];
      const movingRepo = action.repoRoot === action.fromFolder;
      let lastWorkspaceByRepoRoot = state.lastWorkspaceByRepoRoot;
      if (remembered && (movingRepo || belongsToMovedWorkspace(remembered))) {
        if (movingRepo) lastWorkspaceByRepoRoot = removeRecordKey(lastWorkspaceByRepoRoot, action.repoRoot);
        const key = movingRepo ? action.toFolder : action.repoRoot;
        lastWorkspaceByRepoRoot = setBoundedRecord(lastWorkspaceByRepoRoot, key,
          (movingRepo && lastWorkspaceByRepoRoot[key]) || moveMaybe(remembered) || remembered);
      }
      return {
        ...state,
        chats: state.chats.map((chat) =>
          belongsToMovedWorkspace(chat.folder)
            ? { ...chat, folder: moveFolder(chat.folder) }
            : chat,
        ),
        lastWorkspaceByRepoRoot,
        lastWorkspaceFolder: moveMaybe(state.lastWorkspaceFolder),
        newAgentFolder: moveMaybe(state.newAgentFolder),
        activeChatByFolder: moveRecordKeysMatching(
          state.activeChatByFolder,
          belongsToMovedWorkspace,
          moveFolder,
        ),
        workspaceActivityByFolder: moveRecordKeysMatching(
          state.workspaceActivityByFolder,
          belongsToMovedWorkspace,
          moveFolder,
        ),
        workbenchByScope: moveRecordKeysMatching(
          state.workbenchByScope,
          belongsToMovedWorkspace,
          moveFolder,
        ),
        currentRepositoryByWorkspace: moveRecordKeysMatching(
          state.currentRepositoryByWorkspace,
          belongsToMovedWorkspace,
          moveFolder,
        ),
        pendingWorkspaceValidationFolder: moveMaybe(
          state.pendingWorkspaceValidationFolder,
        ),
        pendingChatHydrationFolder: moveMaybe(state.pendingChatHydrationFolder),
      };
    }
    case "SET_LOADING":
      return { ...state, isLoading: action.loading };
    case "SET_AI_SETTINGS":
      return { ...state, aiSettings: action.settings };
    case "REVALIDATE_CLOUD_CHATS": {
      const folder = selectActiveFolder(state);
      // A lifecycle remount (including hot refresh) must release cached cloud
      // content until this account is confirmed, without treating that read as
      // deletion. Keep navigation and owner-scoped UI until the catalog settles.
      return {
        ...state,
        chats: state.chats.filter(chat => !isCloudWorkspace(chat.folder)),
        ...(folder && isCloudWorkspace(folder) ? {
          pendingWorkspaceValidationFolder: folder,
          pendingChatHydrationFolder: folder,
        } : {}),
      };
    }
    case "PRUNE_CLOUD_WORKSPACES": {
      const folders = action.folders.filter(folder => isCloudWorkspace(folder) || isRemoteDestinationValue(folder));
      if (!folders.length) return state;
      const removed = (folder: string) => folders.some(root => folderIsWithinRoot(folder, root));
      // Unsent drafts belong to the chats being removed, as DELETE_CHAT drops them.
      const removedChat = (chatId: string) => {
        const folder = cloudFolderForChatId(chatId) ?? remoteFolderForChatId(chatId);
        return folder !== null && removed(folder);
      };
      const activeRemoved = removed(selectActiveFolder(state) ?? "");
      let next = state;
      for (const folder of folders) {
        next = reducer(next, { type: "REMOVE_WORKSPACE_UI_STATE", folder, repoRoot: folder });
      }
      return {
        ...next,
        retiredDraftChatIds: retireDraftChats(state, [
          ...state.chats.filter(chat => removed(chat.folder)).map(chat => chat.id),
          ...Object.keys(state.chatComposerDrafts).filter(removedChat),
          ...Object.keys(state.pendingAutoSend).filter(removedChat),
          ...Object.keys(state.parkedTurns).filter(removedChat),
          ...Object.keys(state.queuedEdits).filter(removedChat),
        ]),
        chats: next.chats.filter(chat => !removed(chat.folder)),
        chatComposerDrafts: removeRecordKeysMatching(next.chatComposerDrafts, removedChat),
        editComposerDrafts: removeRecordKeysMatching(next.editComposerDrafts, key => removedChat(editDraftChatId(key))),
        queuedEdits: removeRecordKeysMatching(next.queuedEdits, removedChat),
        pendingAutoSend: removeRecordKeysMatching(next.pendingAutoSend, removedChat),
        parkedTurns: removeRecordKeysMatching(next.parkedTurns, removedChat),
        pendingComposerAppend: next.pendingComposerAppend?.chatId && removedChat(next.pendingComposerAppend.chatId)
          ? null : next.pendingComposerAppend,
        pendingWorkspaceValidationFolder:
          state.pendingWorkspaceValidationFolder !== selectActiveFolder(state) &&
          state.pendingWorkspaceValidationFolder !== state.lastWorkspaceFolder
            ? state.pendingWorkspaceValidationFolder : next.pendingWorkspaceValidationFolder,
        pendingChatHydrationFolder: next.pendingChatHydrationFolder && removed(next.pendingChatHydrationFolder) ? null : next.pendingChatHydrationFolder,
        lastWorkspaceByRepoRoot: removeRecordKeysMatching(next.lastWorkspaceByRepoRoot, removed),
        ...(activeRemoved ? {
          activePage: state.activePage === "workspace" ? "dashboard" : state.activePage,
          lastHomePage: state.activePage === "workspace" ? "dashboard" : state.lastHomePage,
          activeChatId: null,
          newAgentFolder: null,
          lastWorkspaceFolder: null,
          pendingChatHydrationFolder: null,
        } : {}),
      };
    }
    case "HYDRATE_CHATS": {
      const previousById = new Map(state.chats.map(chat => [chat.id, chat]));
      const migrated = action.chats.map(chat => migratePersistedChat(chat, previousById.get(chat.id)));
      const chats = migrated.length === state.chats.length && migrated.every((chat, index) => chat === state.chats[index])
        ? state.chats : migrated;
      const pending = state.pendingWorkspaceValidationFolder;
      const confirmsPendingTarget = pending &&
        (selectActiveFolder(state) === pending || state.lastWorkspaceFolder === pending) &&
        action.confirmedCloudWorkspaces?.includes(pending);
      const pendingChats = state.pendingChatHydrationFolder;
      const confirmed = action.confirmedCloudWorkspaces;
      const chatsConfirmed = !!(pendingChats && confirmed &&
        (isCloudWorkspace(pendingChats) ? confirmed.includes(pendingChats) : action.confirmedLocalChats !== false));
      // An exact link owns selection until this workspace's list confirms.
      const linkedId = state.activePage === "workspace" && pendingChats && selectActiveFolder(state) === pendingChats
        ? state.pendingLinkedChatId : null;
      const linkedChat = linkedId && chatsConfirmed
        ? chats.find(chat => chat.id === linkedId && chat.folder === pendingChats && !chat.archived && chat.kind !== "terminal")
        : undefined;
      const conversationIds = new Set(chats.map((chat) => chat.id));
      // A Local refresh cannot prune another backend's Browser tabs while its
      // authorized conversation list has not arrived yet.
      if (confirmed) for (const scope of Object.values(state.workbenchByScope)) {
        for (const tab of scope.tabs) {
          const owner = tab.browserConversationId ?? tab.chatId;
          const folder = cloudFolderForChatId(owner ?? null);
          if (owner && folder && !confirmed.includes(folder)) conversationIds.add(owner);
          if (owner && !folder && action.confirmedLocalChats === false) conversationIds.add(owner);
        }
      }
      const hydrated = {
        ...state,
        chats,
        activeChatId: linkedId ? linkedChat?.id ?? null : action.activeChatId,
        newAgentFolder: linkedChat ? null : state.newAgentFolder,
        pendingWorkspaceValidationFolder: confirmsPendingTarget ? null : pending,
        pendingChatHydrationFolder: chatsConfirmed ? null : pendingChats,
        pendingLinkedChatId: chatsConfirmed ? null : linkedId,
        workbenchByScope: retainBrowserTabsForConversations(
          state.workbenchByScope,
          conversationIds,
        ),
        ...withoutChatDrafts(state, deletedLocalChats(state, action)),
      };
      return linkedChat ? activateHostingTab(hydrated, linkedChat.id) : hydrated;
    }
    case "MERGE_CHATS": {
      // Cross-device sync: add missing chats and refresh older copies without touching
      // activeChatId, drafts or local UI state. The updatedAt guard keeps a stale
      // notification from reverting a just-made local edit.
      if (action.chats.length === 0) return state;
      const byId = new Map(state.chats.map((c) => [c.id, c]));
      let changed = false;
      for (const raw of action.chats) {
        const existing = byId.get(raw.id);
        const incoming = migratePersistedChat(raw, existing);
        if (!existing) {
          byId.set(incoming.id, incoming);
          changed = true;
        } else if ((incoming.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
          byId.set(incoming.id, { ...existing, ...incoming });
          changed = true;
        }
      }
      return changed ? { ...state, chats: [...byId.values()] } : state;
    }
    case "ADD_CHAT": {
      // Chat tabs are unbounded (the strip scrolls), so nothing is evicted. The chat
      // carries its own folder, so it consumes the EmptyComposer scope.
      return {
        ...state,
        workspaceActivityByFolder: action.recordWorkspaceActivity
          ? nextWorkspaceActivityRecord(
              state.workspaceActivityByFolder,
              action.chat.folder,
            )
          : state.workspaceActivityByFolder,
        chats: [...state.chats, action.chat],
        activeChatId: action.chat.id,
        newAgentFolder: null,
        ...(action.openWorkspace
          ? {
              activePage: "workspace" as const,
              lastWorkspaceFolder: action.chat.folder,
              lastWorkspaceByRepoRoot: setBoundedRecord(
                state.lastWorkspaceByRepoRoot,
                action.openWorkspace.repoRoot,
                action.chat.folder,
              ),
              pendingWorkspaceValidationFolder: action.openWorkspace
                .validationPending
                ? action.chat.folder
                : null,
              workspaceListFilter: workspaceListFilterForOpenedRepo(
                state.workspaceListFilter,
                action.openWorkspace.repoRoot,
                loadProjects(),
              ),
            }
          : {}),
      };
    }
    case "SET_ACTIVE_CHAT":
      // Activating an existing chat also clears the scope override;
      // the user left the new-agent surface. Only the empty case
      // preserves the override so "+" on a workspace flows through.
      return activateHostingTab({
        ...state,
        activeChatId: action.id,
        pendingLinkedChatId: action.id === null ? state.pendingLinkedChatId : null,
        newAgentFolder: action.id === null ? state.newAgentFolder : null,
      }, action.id);
    case "OPEN_SIDE_CHAT": {
      const scope = workbenchScopeForFolder(action.chat.folder);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      const existing = cur.tabs.find((tab) => tab.type === "chat" && tab.chatId === action.chat.id);
      const replaced = existing || !action.replaceChatId
        ? undefined
        : cur.tabs.find((tab) => tab.type === "chat" && tab.chatId === action.replaceChatId);
      const tab = existing ?? (replaced
        ? { ...replaced, chatId: action.chat.id }
        : createSideChatTab(action.chat.id, action.chat.title || "Side chat"));
      return {
        ...state,
        workspaceActivityByFolder: action.recordWorkspaceActivity
          ? nextWorkspaceActivityRecord(state.workspaceActivityByFolder, action.chat.folder)
          : state.workspaceActivityByFolder,
        chats: state.chats.some((chat) => chat.id === action.chat.id)
          ? state.chats
          : [...state.chats, action.chat],
        activeChatId: action.chat.id,
        newAgentFolder: null,
        workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
          ...cur,
          tabs: existing
            ? cur.tabs
            : replaced
              ? cur.tabs.map((row) => (row === replaced ? tab : row))
              : orderWorkbenchTabs([...cur.tabs, tab]),
          activeId: tab.id,
        }),
      };
    }
    case "DELETE_CHAT": {
      const deleted = state.chats.find((c) => c.id === action.id);
      const next = state.chats.filter((c) => c.id !== action.id);
      const nextDrafts =
        action.id in state.chatComposerDrafts
          ? Object.fromEntries(
              Object.entries(state.chatComposerDrafts).filter(
                ([k]) => k !== action.id,
              ),
            )
          : state.chatComposerDrafts;
      const editPrefix = `${action.id}:`;
      const hasEditDrafts = Object.keys(state.editComposerDrafts).some((k) =>
        k.startsWith(editPrefix),
      );
      const nextEditDrafts = hasEditDrafts
        ? Object.fromEntries(
            Object.entries(state.editComposerDrafts).filter(
              ([k]) => !k.startsWith(editPrefix),
            ),
          )
        : state.editComposerDrafts;
      // Replace a deleted active chat with the most recent live sibling in its
      // workspace; the last chat in the global array could be in another worktree.
      // Null only when no live chats remain, and the tab strip then creates one.
      let nextActiveId = state.activeChatId;
      if (state.activeChatId === action.id) {
        const pick = (pred: (c: ChatThread) => boolean): string | null => {
          let best: ChatThread | null = null;
          for (const c of next) {
            if (c.archived || !pred(c)) continue;
            if (!best || (c.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = c;
          }
          return best?.id ?? null;
        };
        nextActiveId =
          (deleted?.folder ? pick((c) => c.folder === deleted.folder) : null) ??
          pick(() => true);
      }
      return {
        ...state,
        retiredDraftChatIds: retireDraftChats(state, [action.id]),
        chats: next,
        activeChatId: nextActiveId,
        // No replacement in that workspace: keep the chrome on it, as ARCHIVE_CHAT does.
        newAgentFolder:
          state.activeChatId === action.id && nextActiveId === null
            ? (deleted?.folder ?? state.newAgentFolder)
            : state.newAgentFolder,
        chatComposerDrafts: nextDrafts,
        editComposerDrafts: nextEditDrafts,
        queuedEdits: removeRecordKey(state.queuedEdits, action.id),
        pendingAutoSend: removeRecordKey(state.pendingAutoSend, action.id),
        parkedTurns: removeRecordKey(state.parkedTurns, action.id),
        workbenchByScope: removeConversationBrowserTabs(
          state.workbenchByScope,
          action.id,
        ),
      };
    }
    case "ARCHIVE_CHAT": {
      // Archive clears the pin so a restored chat does not reappear pinned. If it was
      // active, newAgentFolder keeps the chrome on its workspace; callers that pick a
      // replacement override this with SET_ACTIVE_CHAT.
      const target = state.chats.find((c) => c.id === action.id);
      if (!target || target.archived) return state;
      // Closing is a local metadata edit. Advance past the observed row even
      // when the device clock lags the engine, so an in-flight pre-close
      // snapshot cannot win a timestamp tie and reopen the optimistic tab.
      const updatedAt = nextChatUpdatedAt(target);
      const wasActive = state.activeChatId === action.id;
      // Hand the selection to the most recent live sibling in the same workspace; a
      // null selection renders a dead Conversation pane. Callers with a better pick
      // dispatch SET_ACTIVE_CHAT afterwards.
      let replacementId: string | null = null;
      if (wasActive) {
        let best: ChatThread | null = null;
        for (const c of state.chats) {
          if (c.id === action.id || c.archived || c.folder !== target.folder)
            continue;
          if (!best || (c.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = c;
        }
        replacementId = best?.id ?? null;
      }
      return {
        ...state,
        chats: state.chats.map((c) =>
          c.id === action.id ? { ...c, archived: true, pinned: false, updatedAt } : c,
        ),
        activeChatId: wasActive ? replacementId : state.activeChatId,
        newAgentFolder:
          wasActive && replacementId === null
            ? target.folder
            : state.newAgentFolder,
      };
    }
    case "UNARCHIVE_CHAT": {
      // Restore a closed chat from History back into the tab strip.
      // Restored tabs follow the same placement contract as new tabs: append
      // at the right. createdAt is the persisted strip-order key, so advance it
      // beyond every live sibling (also handles two opens in one millisecond).
      const target = state.chats.find((c) => c.id === action.id);
      if (!target || !target.archived) return state;
      let reopenedAt = Date.now();
      for (const chat of state.chats) {
        if (chat.folder !== target.folder || chat.archived) continue;
        const createdAt = Number.isFinite(chat.createdAt) ? chat.createdAt : 0;
        reopenedAt = Math.max(reopenedAt, createdAt + 1);
      }
      return {
        ...state,
        chats: state.chats.map((c) =>
          c.id === action.id
            ? {
                ...c,
                archived: false,
                createdAt: reopenedAt,
                updatedAt: nextChatUpdatedAt(target, reopenedAt),
              }
            : c,
        ),
      };
    }
    case "UPDATE_CHAT_TITLE":
      return {
        ...state,
        chats: state.chats.map((c) =>
          c.id === action.id
            ? { ...c, title: action.title, updatedAt: nextChatUpdatedAt(c) }
            : c,
        ),
      };
    case "UPDATE_CHAT_TITLE_IF":
      return {
        ...state,
        chats: state.chats.map((c) =>
          c.id === action.id && c.title === action.expectedTitle
            ? { ...c, title: action.title, updatedAt: nextChatUpdatedAt(c) }
            : c,
        ),
      };
    case "SET_CHAT_COMPOSER_MODE": {
      const chat = state.chats.find((value) => value.id === action.id);
      if (!chat || chat.folder !== action.folder || (chat.composerModeRevision ?? 0) > action.revision ||
          ((chat.composerMode ?? "code") === action.mode && (chat.composerModeRevision ?? 0) === action.revision)) return state;
      return { ...state, chats: state.chats.map((value) => value === chat ?
        { ...chat, composerMode: action.mode, composerModeRevision: action.revision } : value) };
    }
    case "UPDATE_CHAT_SETTINGS":
      return {
        ...state,
        chats: state.chats.map((c) => {
          if (c.id !== action.id) return c;
          const agentWasUpdated = Object.prototype.hasOwnProperty.call(
            action.updates,
            "agentId",
          );
          const nextAgentId = agentWasUpdated
            ? action.updates.agentId
            : c.agentId;
          const agentChanged = nextAgentId !== c.agentId;
          const requestedBinding = Object.prototype.hasOwnProperty.call(
            action.updates,
            "providerBinding",
          )
            ? action.updates.providerBinding
            : c.providerBinding;
          const bindingWasUpdated = Object.prototype.hasOwnProperty.call(
            action.updates,
            "providerBinding",
          );
          const sessionWasUpdated = Object.prototype.hasOwnProperty.call(
            action.updates,
            "sessionId",
          );
          const explicitSessionReset =
            sessionWasUpdated && !action.updates.sessionId;
          const providerBinding = explicitSessionReset
            ? undefined
            : requestedBinding?.providerId === nextAgentId
              ? requestedBinding
              : undefined;
          const providerMetadata = providerBinding
            ? agentChanged
              ? action.updates.providerMetadata
              : (action.updates.providerMetadata ?? c.providerMetadata)
            : undefined;
          return {
            ...c,
            ...action.updates,
            ...(action.updates.fast !== undefined ? { speed: action.updates.speed } : {}),
            // A durable provider binding belongs to exactly one provider. An
            // agent switch keeps the Zeros conversation but must never carry
            // the old provider's resume handle into the new adapter.
            providerBinding,
            ...(agentChanged || bindingWasUpdated || sessionWasUpdated
              ? {
                  sessionId:
                    providerBinding?.legacySessionId ??
                    providerBinding?.resumeId ??
                    (sessionWasUpdated
                      ? action.updates.sessionId
                      : agentChanged
                        ? undefined
                        : c.sessionId),
                  providerMetadata,
                }
              : {}),
            updatedAt: nextChatUpdatedAt(c),
          };
        }),
      };
    case "TOUCH_CHAT":
      return {
        ...state,
        chats: state.chats.map((c) =>
          c.id === action.id ? { ...c, updatedAt: nextChatUpdatedAt(c) } : c,
        ),
      };
    case "TOGGLE_PIN_CHAT":
      return {
        ...state,
        chats: state.chats.map((c) =>
          c.id === action.id ? { ...c, pinned: !c.pinned } : c,
        ),
      };
    case "SET_CHAT_DRAFT":
      if (state.retiredDraftChatIds?.includes(action.chatId)) return state;
      return {
        ...state,
        chatComposerDrafts: {
          ...state.chatComposerDrafts,
          [action.chatId]: action.draft,
        },
      };
    case "CLEAR_CHAT_DRAFT": {
      if (!(action.chatId in state.chatComposerDrafts)) return state;
      const next = { ...state.chatComposerDrafts };
      delete next[action.chatId];
      return { ...state, chatComposerDrafts: next };
    }
    case "SET_EDIT_DRAFT": {
      if (state.retiredDraftChatIds?.includes(action.chatId)) return state;
      const key = `${action.chatId}:${action.messageId}`;
      return {
        ...state,
        editComposerDrafts: {
          ...state.editComposerDrafts,
          [key]: action.stash,
        },
      };
    }
    case "CLEAR_EDIT_DRAFT": {
      const key = `${action.chatId}:${action.messageId}`;
      if (!(key in state.editComposerDrafts)) return state;
      const next = { ...state.editComposerDrafts };
      delete next[key];
      return { ...state, editComposerDrafts: next };
    }
    case "SET_QUEUED_EDIT":
      if (state.retiredDraftChatIds?.includes(action.chatId)) return state;
      return { ...state, queuedEdits: { ...state.queuedEdits, [action.chatId]: action.edit } };
    case "CLEAR_QUEUED_EDIT":
      if (!(action.chatId in state.queuedEdits)) return state;
      return { ...state, queuedEdits: removeRecordKey(state.queuedEdits, action.chatId) };
    case "ENQUEUE_COMPOSER_APPEND":
      return { ...state, pendingComposerAppend: action.append };
    case "CONSUME_COMPOSER_APPEND":
      // Guard against double-consume races (two AgentChat instances
      // briefly mounted during chat-switch, both watching the slot).
      if (state.pendingComposerAppend?.id !== action.id) return state;
      return { ...state, pendingComposerAppend: null };
    case "ENQUEUE_CHAT_SUBMISSION":
      return { ...state, pendingChatSubmission: action.submission };
    case "CONSUME_CHAT_SUBMISSION":
      // Only clear if the id matches — prevents a race where a new
      // submission lands between AIChatPanel reading and dispatching.
      if (state.pendingChatSubmission?.id !== action.id) return state;
      return { ...state, pendingChatSubmission: null };
    case "REQUEST_AUTO_SEND": {
      // Keep the ORIGINAL stamp when a chat is armed twice (a second Send
      // while still provisioning): the wait the watchdog bounds started at the
      // first press, and re-stamping would let repeated presses extend it
      // indefinitely.
      if (state.pendingAutoSend[action.chatId] !== undefined || state.retiredDraftChatIds?.includes(action.chatId)) return state;
      // A seeded draft (dispatcher, plan hand-off, reconnect park) leaves the
      // composer for the queue row; existing parked rows are simply re-armed.
      const draft = state.chatComposerDrafts[action.chatId];
      const move = !state.parkedTurns[action.chatId]?.length && composerDraftHasPayload(draft);
      return {
        ...state,
        pendingAutoSend: { ...state.pendingAutoSend, [action.chatId]: Date.now() },
        ...(move ? {
          parkedTurns: { ...state.parkedTurns, [action.chatId]: [{ ...draft!, id: newParkedTurnId() }] },
          chatComposerDrafts: removeRecordKey(state.chatComposerDrafts, action.chatId),
        } : {}),
      };
    }
    case "CONSUME_AUTO_SEND": {
      if (state.pendingAutoSend[action.chatId] === undefined) return state;
      const next = { ...state.pendingAutoSend };
      delete next[action.chatId];
      return { ...state, pendingAutoSend: next };
    }
    case "PARK_TURN": {
      if (state.retiredDraftChatIds?.includes(action.chatId)) return state;
      const rows = state.parkedTurns[action.chatId] ?? [];
      // The composer refuses a Send past the bound and keeps its text.
      if (rows.length >= MAX_PARKED_TURNS || rows.some(row => row.id === action.turn.id)) return state;
      return {
        ...state,
        // Keep the original stamp, as REQUEST_AUTO_SEND does.
        pendingAutoSend: state.pendingAutoSend[action.chatId] !== undefined
          ? state.pendingAutoSend
          : { ...state.pendingAutoSend, [action.chatId]: Date.now() },
        parkedTurns: { ...state.parkedTurns, [action.chatId]: [...rows, action.turn] },
        chatComposerDrafts: removeRecordKey(state.chatComposerDrafts, action.chatId),
      };
    }
    case "CLEAR_PARKED_TURN": {
      const rows = state.parkedTurns[action.chatId];
      if (!rows?.some(row => row.id === action.id)) return state;
      const rest = rows.filter(row => row.id !== action.id);
      return rest.length > 0
        ? { ...state, parkedTurns: { ...state.parkedTurns, [action.chatId]: rest } }
        : {
            ...state,
            parkedTurns: removeRecordKey(state.parkedTurns, action.chatId),
            pendingAutoSend: removeRecordKey(state.pendingAutoSend, action.chatId),
          };
    }
    case "SET_NEW_AGENT_FOLDER":
      return { ...state, newAgentFolder: action.folder };
    case "BUMP_PROJECT_GENERATION":
      return { ...state, projectGeneration: state.projectGeneration + 1 };
    // Workbench cases edit the active worktree's slice, seeded from its default
    // home tabs when absent.
    case "OPEN_WORKBENCH_TERMINAL":
    case "RECONCILE_WORKBENCH_TERMINALS": {
      const scope = workbenchScopeForFolder(action.scope);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      const next =
        action.type === "OPEN_WORKBENCH_TERMINAL"
          ? openTerminalTab(cur, action)
          : reconcileTerminalTabs(
              cur,
              new Map(action.titles),
              (id) =>
                id === "setup" ||
                (isRunSessionId(id) || id === "run:add"
                  ? action.actionsReady
                  : action.sessionsReady),
            );
      if (next === cur) return state;
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(
          state.workbenchByScope,
          scope,
          next,
        ),
      };
    }
    case "RESET_WORKBENCH_TABS": {
      const scope = workbenchScopeKey(state);
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(
          state.workbenchByScope,
          scope,
          defaultTabs(action.firstPanel),
        ),
      };
    }
    case "MIGRATE_DESIGN_PRESENTATION": {
      const scope = workbenchScopeForFolder(action.scope);
      const current = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      const next = migrateDesignPresentation(current, action.kind);
      if (next === current) return state;
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, next),
      };
    }
    case "ADD_WORKBENCH_TAB": {
      const scope = action.scope ?? workbenchScopeKey(state);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      // Design + Changes + Review are singletons. A duplicate add
      // activates the existing home tab instead of creating duplicate
      // persistent surfaces. File and Browser tabs are both multi-instance and
      // closable; ADD strips legacy/caller pins below.
      if (
        action.tab.type === "changes" ||
        action.tab.type === "review" ||
        action.tab.type === "agents" ||
        action.tab.type === "design"
      ) {
        const existing = cur.tabs.find((t) => t.type === action.tab.type);
        if (existing) {
          if (action.activate === false || cur.activeId === existing.id)
            return state;
          return {
            ...state,
            workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
              ...cur,
              activeId: existing.id,
            }),
          };
        }
      }
      // Duplicate ids break React keys and active-tab lookup; treat them as an
      // idempotent add rather than corrupting the slice.
      if (cur.tabs.some((t) => t.id === action.tab.id)) return state;
      // ADDs never mint permanence: the fixed Files home is born only with the
      // slice (defaultTabs/normalizeWorkbenchTabs), so a stray caller flag can't
      // create a second unremovable tab.
      const tab =
        action.tab.type === "changes" ||
        action.tab.type === "review" ||
        action.tab.type === "agents" ||
        action.tab.type === "design"
          ? { ...action.tab, pinned: true }
          : action.tab.pinned || action.tab.fixed
            ? { ...action.tab, pinned: false, fixed: undefined }
            : action.tab;
      const activeId = action.activate !== false ? tab.id : cur.activeId;
      const next: WorkbenchScopeState = {
        ...cur,
        // If the user previously closed every File surface, the next File
        // reclaims the leading slot; later File/Browser tabs append normally.
        tabs: orderWorkbenchTabs([...cur.tabs, tab]),
        activeId,
        recentBrowsers:
          tab.type === "browser"
            ? recordRecentBrowser(cur.recentBrowsers, tab)
            : cur.recentBrowsers,
      };
      return {
        ...state,
        workspaceActivityByFolder:
          action.activate === false
            ? state.workspaceActivityByFolder
            : nextWorkspaceActivityRecord(
                state.workspaceActivityByFolder,
                scope,
              ),
        workbenchByScope: setWorkbenchScope(
          state.workbenchByScope,
          scope,
          next,
        ),
      };
    }
    case "REMOVE_WORKBENCH_TAB": {
      const scope = action.scope ?? workbenchScopeKey(state);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      // The pinned Design/Changes/Review homes are permanent; extra File and
      // Browser tabs close normally, including blank ones.
      const target = cur.tabs.find((t) => t.id === action.id);
      if (!target) return state;
      if (
        target.type === "changes" ||
        target.type === "review" ||
        target.type === "agents" ||
        target.type === "design"
      )
        return state;
      // The FIXED Files home is permanent too, but its ✕ means "close the
      // FILE": revert the tab to the blank Open-file tree in place (same id,
      // same slot, stays active). Already blank → nothing to close.
      if (target.type === "files" && target.fixed) {
        if (!target.filePath) return state;
        return {
          ...state,
          workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
            ...cur,
            tabs: cur.tabs.map((t) =>
              t.id === target.id ? blankFixedFilesTab(t) : t,
            ),
          }),
        };
      }
      const next = removeWorkbenchTabs(cur, (t) => t.id === action.id);
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(
          state.workbenchByScope,
          scope,
          next,
        ),
      };
    }
    case "ACTIVATE_WORKBENCH_TAB": {
      const scope = action.scope ?? workbenchScopeKey(state);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      if (!cur.tabs.some((t) => t.id === action.id)) return state;
      const terminal = cur.tabs.find(
        (t) => t.id === action.id && t.type === "terminal",
      );
      if (terminal?.terminalId) {
        return reducer(state, {
          type: "OPEN_WORKBENCH_TERMINAL",
          scope,
          terminalId: terminal.terminalId,
          title: terminal.title,
        });
      }
      if (cur.activeId === action.id) return state;
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
          ...cur,
          activeId: action.id,
        }),
      };
    }
    case "OPEN_REQUESTED_CHANGES_FILE": {
      const cur = state.workbenchByScope[action.scope];
      const source = cur?.tabs.find((tab) => tab.id === action.id);
      // A completed read cannot steal focus after a tab, file or owner switch,
      // nor replay the fallback when the user returns to Changes later.
      if (
        workbenchScopeKey(state) !== action.scope ||
        cur?.activeId !== action.id ||
        source?.type !== "changes" ||
        source.filePath !== action.path ||
        source.changesRequestedFile !== action.path
      ) return state;
      const consumed = reducer(state, {
        type: "UPDATE_WORKBENCH_TAB",
        scope: action.scope,
        id: action.id,
        updates: { changesRequestedFile: undefined },
      });
      const opened = reducer(
        consumed,
        buildDirectFileOpenAction(cur.tabs, action.filePath, {
          scope: action.scope,
          literalPath: true,
        }),
      );
      const id = opened.workbenchByScope[action.scope].activeId;
      if (!id) return state;
      return reducer(opened, {
        type: "UPDATE_WORKBENCH_TAB",
        scope: action.scope,
        id,
        updates: {
          diff: false,
          diffScope: "all",
          diffSha: undefined,
          diffHistory: undefined,
          turnChatId: undefined,
          turnId: undefined,
          discardable: false,
          isNewFile: false,
          viewerMode: undefined,
        },
      });
    }
    case "OPEN_WORKBENCH_TAB": {
      const scope = action.scope ?? workbenchScopeKey(state);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      const target = cur.tabs.find((tab) => tab.id === action.id);
      const nextFilePath = action.updates?.filePath;
      const openedDifferentFile =
        target?.type === "files" &&
        typeof nextFilePath === "string" &&
        nextFilePath.trim().length > 0 &&
        nextFilePath !== target.filePath;
      const updated = action.updates
        ? reducer(state, {
            type: "UPDATE_WORKBENCH_TAB",
            id: action.id,
            updates: action.updates,
            scope: action.scope,
          })
        : state;
      const withActivity = openedDifferentFile
        ? {
            ...updated,
            workspaceActivityByFolder: nextWorkspaceActivityRecord(
              updated.workspaceActivityByFolder,
              scope,
            ),
          }
        : updated;
      return reducer(withActivity, {
        type: "ACTIVATE_WORKBENCH_TAB",
        id: action.id,
        scope: action.scope,
      });
    }
    case "CLOSE_WORKBENCH_FILE_IF_MATCHES": {
      const cur =
        state.workbenchByScope[action.scope] ?? defaultScopeFor(action.scope);
      const target = cur.tabs.find((tab) => tab.id === action.id);
      // Missing-file closes are delayed to tolerate atomic-save renames. The
      // owning tab may point at another path by the time that grace expires;
      // make the identity check and mutation one reducer transaction.
      if (
        !target ||
        (target.type !== "files" && target.type !== "changes") ||
        target.filePath !== action.path
      )
        return state;
      return reducer(state, {
        type: "UPDATE_WORKBENCH_TAB",
        scope: action.scope,
        id: action.id,
        updates: {
          filePath: undefined,
          diff: false,
          diffScope: undefined,
          diffSha: undefined,
          diffHistory: undefined,
          turnChatId: undefined,
          turnId: undefined,
          discardable: false,
          isNewFile: false,
          viewerMode: undefined,
        },
      });
    }
    case "REORDER_WORKBENCH_TABS": {
      const scope = workbenchScopeKey(state);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      // Tabs missing from the id list stay at the end.
      const byId = new Map(cur.tabs.map((t) => [t.id, t] as const));
      const reordered: WorkbenchTab[] = [];
      for (const id of action.ids) {
        const tab = byId.get(id);
        if (tab) {
          reordered.push(tab);
          byId.delete(id);
        }
      }
      for (const tab of byId.values()) reordered.push(tab);
      // Pinned workbench homes keep their canonical slots no matter what order the
      // caller supplied; File tabs remain closable.
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
          ...cur,
          tabs: orderWorkbenchTabs(reordered),
          activeId: cur.activeId,
        }),
      };
    }
    case "UPDATE_WORKBENCH_TAB": {
      const scope = action.scope ?? workbenchScopeKey(state);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      const target = cur.tabs.find((t) => t.id === action.id);
      if (!target) return state;
      // An update that clears a File path means "close the file". The FIXED
      // Files home reverts to its blank Open-file state in place (it can never
      // be removed); an extra File tab closes with its file — closing one
      // never silently turns it into a second blank tab.
      if (
        target.type === "files" &&
        Object.prototype.hasOwnProperty.call(action.updates, "filePath") &&
        (!action.updates.filePath || !action.updates.filePath.trim())
      ) {
        if (target.fixed) {
          if (!target.filePath) return state;
          return {
            ...state,
            workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
              ...cur,
              tabs: cur.tabs.map((t) =>
                t.id === target.id ? blankFixedFilesTab(t) : t,
              ),
            }),
          };
        }
        const next = removeWorkbenchTabs(cur, (t) => t.id === action.id);
        return {
          ...state,
          workbenchByScope: setWorkbenchScope(
            state.workbenchByScope,
            scope,
            next,
          ),
        };
      }
      let updatedTarget: WorkbenchTab = {
        ...target,
        ...action.updates,
        // Type, not mutable persisted metadata, owns the close invariant.
        pinned:
          target.type === "changes" ||
          target.type === "review" ||
          target.type === "agents" ||
          target.type === "design",
        // Permanence is born with the slice (defaultTabs/normalizeWorkbenchTabs):
        // updates can neither demote the fixed Files home nor mint a new one.
        fixed: target.fixed,
      };
      if (target.skillSource && Object.prototype.hasOwnProperty.call(action.updates, "filePath") &&
        action.updates.filePath !== target.filePath && !Object.prototype.hasOwnProperty.call(action.updates, "skillSource"))
        updatedTarget.skillSource = undefined;
      if (target.fileGroup && Object.prototype.hasOwnProperty.call(action.updates, "filePath") &&
        !Object.prototype.hasOwnProperty.call(action.updates, "fileGroup"))
        updatedTarget.fileGroup = undefined;
      if (
        (target.type === "files" || target.type === "changes") &&
        Object.prototype.hasOwnProperty.call(action.updates, "filePath") &&
        action.updates.filePath !== target.filePath &&
        !Object.prototype.hasOwnProperty.call(action.updates, "viewerMode")
      ) {
        updatedTarget.viewerMode = undefined;
      }
      if (
        target.type === "files" &&
        Object.prototype.hasOwnProperty.call(action.updates, "filePath") &&
        action.updates.filePath !== target.filePath &&
        !Object.prototype.hasOwnProperty.call(action.updates, "diffView")
      ) {
        updatedTarget.diffView = undefined;
      }
      if (target.type === "browser") {
        const url =
          typeof updatedTarget.url === "string"
            ? updatedTarget.url.trim().slice(0, 8192)
            : "";
        updatedTarget = {
          ...updatedTarget,
          title: url
            ? typeof updatedTarget.title === "string" &&
              updatedTarget.title.trim()
              ? updatedTarget.title.trim().slice(0, 512)
              : "Browser"
            : "Browser",
          url,
          canvasMode: url ? updatedTarget.canvasMode : false,
        };
      } else if (
        target.type === "files" &&
        Object.prototype.hasOwnProperty.call(action.updates, "filePath") &&
        typeof action.updates.filePath === "string"
      ) {
        // File-tree and command-palette selections are literal filesystem
        // identities. Typed paths are normalized by their input boundary.
        const path = action.updates.filePath;
        const suppliedTitle = action.updates.title?.trim();
        updatedTarget = {
          ...updatedTarget,
          filePath: path,
          title:
            suppliedTitle ||
            path.slice(path.lastIndexOf("/") + 1) ||
            "Open file",
        };
      }
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
          ...cur,
          tabs: cur.tabs.map((t) => (t.id === action.id ? updatedTarget : t)),
          recentBrowsers:
            target.type === "browser" &&
            (Object.prototype.hasOwnProperty.call(action.updates, "url") ||
              Object.prototype.hasOwnProperty.call(action.updates, "title"))
              ? recordRecentBrowser(cur.recentBrowsers, updatedTarget)
              : cur.recentBrowsers,
        }),
      };
    }
    case "RECONCILE_WORKBENCH_FILE_DISCARD": {
      const scope = workbenchScopeForFolder(action.scope);
      const cur = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
      if (action.outcome === "removed") {
        // A deleted/staged-new file or reverted rename no longer exists at this
        // path. Close EVERY duplicate File tab for it; leaving any open
        // would expose a stale reader error instead of the tab lifecycle the
        // user requested. The permanent surfaces can't close: the pinned
        // Changes tab clears its selection and the fixed Files home reverts
        // to its blank Open-file state instead.
        const next = removeWorkbenchTabs(
          cur,
          (t) => t.type === "files" && !t.fixed && t.filePath === action.path,
        );
        let revertedPermanent = false;
        const tabs = next.tabs.map((t) => {
          if (t.type === "files" && t.fixed && t.filePath === action.path) {
            revertedPermanent = true;
            return blankFixedFilesTab(t);
          }
          const isChangesHit =
            t.type === "changes" && t.filePath === action.path;
          if (!isChangesHit) return t;
          revertedPermanent = true;
          return {
            ...t,
            filePath: undefined,
            diff: false,
            diffScope: undefined,
            diffSha: undefined,
            diffHistory: undefined,
            turnChatId: undefined,
            turnId: undefined,
            discardable: false,
            isNewFile: false,
            viewerMode: undefined,
          };
        });
        if (next === cur && !revertedPermanent) return state;
        return {
          ...state,
          workbenchByScope: setWorkbenchScope(
            state.workbenchByScope,
            scope,
            revertedPermanent ? { ...next, tabs } : next,
          ),
        };
      }

      // A tracked file still exists at the same path after revert. Every live
      // worktree-diff tab for it (File tabs AND the Changes tab's selection)
      // should land in Edit immediately; `discardable` may already have been
      // cleared if the user switched the Changes filter while git was running.
      // Historical commit/turn diffs remain untouched. The next git refresh may
      // remove the Diff toggle entirely or retain a committed branch diff.
      let changed = false;
      const tabs: WorkbenchTab[] = cur.tabs.map((t) => {
        if (
          (t.type !== "files" && t.type !== "changes") ||
          t.filePath !== action.path ||
          t.diffScope === "commit" ||
          t.diffScope === "turn" ||
          t.diffScope === "history" ||
          (!t.diff && !t.discardable && !t.isNewFile)
        )
          return t;
        changed = true;
        return {
          ...t,
          diff: false,
          discardable: false,
          isNewFile: false,
          viewerMode: "edit",
          contentRevision: (t.contentRevision ?? 0) + 1,
        };
      });
      if (!changed) return state;
      return {
        ...state,
        workbenchByScope: setWorkbenchScope(state.workbenchByScope, scope, {
          ...cur,
          tabs,
        }),
      };
    }
    case "SET_VIEW":
      return { ...state, currentView: action.view };
    case "CONNECT_PROJECT":
      return {
        ...state,
        project: action.project,
        currentView: "workspace",
      };
    case "UPDATE_PROJECT_STATUS":
      return {
        ...state,
        project: state.project
          ? {
              ...state.project,
              status: action.status,
              errorMessage: action.errorMessage,
            }
          : null,
      };
    case "DISCONNECT_PROJECT":
      return {
        ...state,
        project: null,
        currentView: "onboarding",
        browserPickerSelection: null,
      };
    default:
      return state;
  }
}

// State stays flat so the reducer's same-reference no-op returns reach
// Zustand's Object.is skip. `dispatch` is stable, so selecting it never
// re-renders.
export interface WorkspaceStore extends WorkspaceState {
  dispatch: (action: Action) => void;
}

/** The waiting messages of deleted chats are kept outside this store, and so are the files that Zeros saved for their
 *  drafts. A file that something else still uses stays. */
function forgetUnsentMessages(state: WorkspaceState, chatIds: readonly string[]): void {
  const local = state.chats.filter(chat => chatIds.includes(chat.id) && !isCloudWorkspace(chat.folder) && !isRemoteChatRow(chat)).map(chat => chat.id);
  for (const chatId of local) void localQueueJournal().write(chatId, []).catch(() => {});
  const files = collectAttachmentSourceIds(local.map(chatId => [state.chatComposerDrafts[chatId], state.parkedTurns[chatId], state.queuedEdits[chatId],
    Object.entries(state.editComposerDrafts).filter(([key]) => editDraftChatId(key) === chatId)]));
  // After the reducer, so that these drafts no longer count as a use.
  if (files?.length) queueMicrotask(() => void discardAttachmentSources(files).catch(() => {}));
}

/** Transcript side effects of renderer-originated chat lifecycle actions.
 * ADD_CHAT is only ever a chat this renderer just created (engine rows arrive
 * through HYDRATE/MERGE), so its transcript is known to be empty; DELETE_CHAT
 * must not leave a cached copy behind. */
function noteChatTranscriptLifecycle(state: WorkspaceState, action: Action): void {
  const deleted = action.type === "DELETE_CHAT" ? [action.id] : action.type === "HYDRATE_CHATS" ? deletedLocalChats(state, action) : [];
  if (deleted.length) {
    forgetUnsentMessages(state, deleted);
    noteChatsDeleted(chatId => deleted.includes(chatId));
  }
  if (action.type === "ADD_CHAT") {
    const chat = action.chat;
    if (chat.kind !== "terminal" && !state.chats.some((known) => known.id === chat.id)) {
      markFreshLocalChat(chat.id, chat.folder);
      if (!chat.providerBinding && !chat.sessionId && !chat.sourceChatId) markFreshCloudChat(chat.id, chat.folder);
    }
  } else if (action.type === "DELETE_CHAT") {
    forgetFreshLocalChat(action.id);
    forgetFreshCloudChat(action.id);
    forgetSideChatSeed(action.id);
    localTranscriptCache.forget(action.id);
    cloudTranscriptCache.forget(action.id);
    const cloud = parseCloudScopedId(action.id);
    if (cloud) retainCloudTranscriptSummaries(chatId => chatId !== action.id, folder => folder === cloudWorkspaceKey(cloud));
  } else if (action.type === "HYDRATE_CHATS" && action.confirmedCloudWorkspaces?.length) {
    const confirmed = new Set(action.confirmedCloudWorkspaces);
    const known = new Set(action.chats.map(chat => chat.id));
    cloudTranscriptCache.retain((chatId, folder) => !confirmed.has(folder) || known.has(chatId));
    noteChatsDeleted((chatId, folder) => confirmed.has(folder) && !known.has(chatId));
    retainCloudTranscriptSummaries(chatId => known.has(chatId), folder => confirmed.has(folder));
  } else if (action.type === "PRUNE_CLOUD_WORKSPACES") {
    cloudTranscriptCache.retain((_chatId, folder) => !action.folders.includes(folder));
    noteChatsDeleted((_chatId, folder) => action.folders.includes(folder));
    retainCloudTranscriptSummaries(() => false, folder => action.folders.includes(folder), true);
  }
}

export const useWorkspaceStore = create<WorkspaceStore>((set, get) => ({
  ...initialState,
  // Both remember passes return the same reference for an unchanged result, so
  // a reducer no-op stays a no-op.
  dispatch: (action) => {
    noteChatTranscriptLifecycle(get(), action);
    set((s) => {
      const next = rememberActiveChatForFolder(rememberActiveFolder(reducer(s, action)));
      if (action.type === "HYDRATE_CHATS" || next === s) return next;
      const navigated = next.activePage !== s.activePage || next.activeRepoId !== s.activeRepoId ||
        next.activeChatId !== s.activeChatId || next.newAgentFolder !== s.newAgentFolder ||
        next.lastWorkspaceFolder !== s.lastWorkspaceFolder;
      return navigated ? { ...next, navigationVersion: (s.navigationVersion ?? 0) + 1 } : next;
    });
  },
}));
bindActiveWorkspaceFolder(() => selectActiveFolder(useWorkspaceStore.getState()), listener =>
  useWorkspaceStore.subscribe((state, previous) => {
    if (selectActiveFolder(state) !== selectActiveFolder(previous)) listener();
  }));

export function getTranscriptBenchmarkNavigationState(
  state: WorkspaceState = useWorkspaceStore.getState(),
  workspaces: readonly GitWorkspace[] = peekLiveWorkspaceUnion(),
): { workspaceId: string | null; chatId: string | null } {
  const folder = selectActiveFolder(state);
  return {
    workspaceId: findWorkspaceForFolder(folder, workspaces)?.id ?? null,
    chatId: state.activeChatId,
  };
}

// The saved chats that told the paths apart leave this Mac's cache now, so what
// they told is saved even when nothing is clicked before the app closes.
if (cloudPlaces.size) {
  schedulePersistUiState(useWorkspaceStore.getState());
  saveScopes(useWorkspaceStore.getState().workbenchByScope);
}

// Start reading the boot chat's Local transcript copy before React renders, so
// the first frames after launch paint it while the engine is still starting.
{
  const boot = useWorkspaceStore.getState();
  const active = boot.chats.find((chat) => chat.id === boot.activeChatId);
  if (active && !active.archived && active.kind !== "terminal") {
    localTranscriptCache.prefetch([active.id]);
  }
}

/** Record one meaningful action or confirmed workspace metadata update.
 * Selection-only surfaces must never call this helper. */
export function recordWorkspaceActivity(folder: string, source: "user" | "metadata" = "user"): void {
  if (source === "user") workspaceWork(folder);
  useWorkspaceStore.getState().dispatch({
    type: "RECORD_WORKSPACE_ACTIVITY",
    folder,
  });
}

// Persist slices when they change. The schedule helpers debounce (300 ms UI
// state, 500 ms drafts) and flush on `beforeunload`; these subscriptions live
// for the app's lifetime.
const stopAttachmentSourceMaintenance = startAttachmentSourceMaintenance(() => [
  useWorkspaceStore.getState().chatComposerDrafts,
  useWorkspaceStore.getState().editComposerDrafts,
  [...liveChatDraftEntries()],
  [...liveEditDraftEntries()],
  withLiveQueuedEdits(useWorkspaceStore.getState().queuedEdits),
  loadPersistedDrafts(),
]);
if (import.meta.hot) import.meta.hot.dispose(stopAttachmentSourceMaintenance);
const stopConfirmedAttachmentPersistence = onAttachmentSourceConfirmed(() => {
  if (!persistDraftsNow(useWorkspaceStore.getState())) throw new Error("Attachment draft storage is unavailable");
});
if (import.meta.hot) import.meta.hot.dispose(stopConfirmedAttachmentPersistence);

subscribeToLiveChatDrafts(() => {
  schedulePersistDrafts(useWorkspaceStore.getState());
});
subscribeToLiveEditDrafts(() => {
  schedulePersistDrafts(useWorkspaceStore.getState());
});
subscribeToLiveQueuedEdits(() => {
  schedulePersistDrafts(useWorkspaceStore.getState());
});
const stopDraftQuitPreparation = onNativeBeforeQuit(async () => {
  persistDraftsNow(useWorkspaceStore.getState());
});
if (import.meta.hot) import.meta.hot.dispose(stopDraftQuitPreparation);

/** Remember side chats made before the `kind: "side"` marker: any chat a
 *  Workbench tab holds (only side chats ever had one) and any unmarked chat
 *  still titled "Side chat", so a later rename or closed tab keeps it out of
 *  the sessions. Runs on the restored state before the first render, and
 *  ahead of React's own store listeners afterwards. */
function rememberLegacySideChats(state: Pick<WorkspaceState, "chats" | "workbenchByScope">): void {
  const ids: string[] = [];
  for (const scope of Object.values(state.workbenchByScope)) {
    for (const tab of scope?.tabs ?? []) if (tab.type === "chat" && tab.chatId) ids.push(tab.chatId);
  }
  for (const chat of state.chats) if (hasLegacySideChatTitle(chat)) ids.push(chat.id);
  if (ids.length) rememberSideChatIds(ids);
}
rememberLegacySideChats(useWorkspaceStore.getState());

onNewRemoteChatsChange(() => rememberRemotePlaces(useWorkspaceStore.getState().chats));
useWorkspaceStore.subscribe((s, prev) => {
  if (s.chats !== prev.chats || s.workbenchByScope !== prev.workbenchByScope) rememberLegacySideChats(s);
  if (s.chats !== prev.chats) pruneLiveEditDrafts(new Set(s.chats.map(chat => chat.id)));
  if (s.chats !== prev.chats || s.lastWorkspaceFolder !== prev.lastWorkspaceFolder) rememberRemotePlaces(s.chats);
  if (
    s.activePage !== prev.activePage ||
    s.workspaceListFilter !== prev.workspaceListFilter ||
    s.workspaceActivityByFolder !== prev.workspaceActivityByFolder ||
    s.createWorkspaceProjectId !== prev.createWorkspaceProjectId ||
    s.lastHomePage !== prev.lastHomePage ||
    s.activeRepoId !== prev.activeRepoId ||
    s.repoPageViewByProject !== prev.repoPageViewByProject ||
    s.currentRepositoryByWorkspace !== prev.currentRepositoryByWorkspace ||
    s.activeChatId !== prev.activeChatId ||
    s.newAgentFolder !== prev.newAgentFolder ||
    s.lastWorkspaceFolder !== prev.lastWorkspaceFolder ||
    s.lastWorkspaceByRepoRoot !== prev.lastWorkspaceByRepoRoot ||
    s.activeChatByFolder !== prev.activeChatByFolder
  ) {
    schedulePersistUiState(s);
  }
  // Keep the pre-v2 key current for downgrade/migration compatibility. The
  // atomic UI snapshot above is preferred on boot, so an interrupted write can
  // never pair a new chat id with an older workspace folder.
  if (s.activeChatId !== prev.activeChatId) {
    setSetting(ACTIVE_CHAT_KEY, s.activeChatId);
  }
  if (s.pendingAutoSend !== prev.pendingAutoSend || s.parkedTurns !== prev.parkedTurns ||
      Object.keys(prev.queuedEdits).some(chatId => !s.queuedEdits[chatId])) {
    // Parking, arming and consuming a turn are the transitions the 500 ms
    // draft debounce must not swallow — see persistDraftsNow. The drafts ride
    // the same snapshot, so this also flushes whatever the composer had.
    // An edit that ended must not come back after a crash either.
    persistDraftsNow(s);
  } else if (
    s.chatComposerDrafts !== prev.chatComposerDrafts ||
    s.editComposerDrafts !== prev.editComposerDrafts ||
    s.queuedEdits !== prev.queuedEdits ||
    s.chats !== prev.chats
  ) {
    schedulePersistDrafts(s);
  }
  // Workbench tabs persist per worktree. Centralized here (not in <Workbench>'s
  // effect) so a tab mutation is saved even when workbench is collapsed.
  if (s.workbenchByScope !== prev.workbenchByScope) {
    saveScopes(s.workbenchByScope);
  }
});

/** Stable `dispatch` without subscribing to state, for event handlers that
 *  must not re-render on unrelated changes. */
export function useWorkspaceDispatch(): (action: Action) => void {
  return useWorkspaceStore((s) => s.dispatch);
}

// Selector hooks re-render only when their slice changes. A selector that
// builds a fresh array or object must use `useShallow` at the call site, or
// return a primitive.

export function useActivePage(): WorkspaceState["activePage"] {
  return useWorkspaceStore((s) => s.activePage);
}

export function useWorkspaceListFilter(): WorkspaceListFilter {
  return useWorkspaceStore((s) => s.workspaceListFilter);
}

export function useWorkspaceActivityByFolder(): Record<string, number> {
  return useWorkspaceStore((s) => s.workspaceActivityByFolder);
}

export function useCreateWorkspaceProjectId(): string | null {
  return useWorkspaceStore((s) => s.createWorkspaceProjectId);
}

/** The project id the Home-tab repo page targets (meaningful when
 *  `activePage === "repo"`), or null. */
export function useActiveRepoId(): string | null {
  return useWorkspaceStore((s) => s.activeRepoId);
}

export function useActiveChatId(): string | null {
  return useWorkspaceStore((s) => s.activeChatId);
}

/** EmptyComposer scope override folder, or null. */
export function useNewAgentFolder(): string | null {
  return useWorkspaceStore((s) => s.newAgentFolder);
}

export function useProjectConnection(): WorkspaceState["project"] {
  return useWorkspaceStore((s) => s.project);
}

/** Bumps when the engine project root swaps (Open Workspace). */
export function useProjectGeneration(): number {
  return useWorkspaceStore((s) => s.projectGeneration);
}

/** The browser tab's element-picker selection (drives @selection
 *  mentions), or null. */
export function useBrowserPickerSelection(): WorkspaceState["browserPickerSelection"] {
  return useWorkspaceStore((s) => s.browserPickerSelection);
}

/** One-shot auto-submit hand-off into Conversation pane's chat, or null. */
export function usePendingChatSubmission(): WorkspaceState["pendingChatSubmission"] {
  return useWorkspaceStore((s) => s.pendingChatSubmission);
}

/** Exact-chat auto-send intent. Selecting one scalar keeps unrelated queued
 * workspace chats from re-rendering this AgentChat. */
export function usePendingAutoSend(chatId: string | null | undefined): boolean {
  return useWorkspaceStore(
    (s) => !!chatId && s.pendingAutoSend[chatId] !== undefined,
  );
}

/** When this chat's first turn was parked, or null. The timestamp — not just
 * the flag — is what lets the drain bound its own wait. */
export function usePendingAutoSendAt(
  chatId: string | null | undefined,
): number | null {
  return useWorkspaceStore((s) =>
    chatId ? (s.pendingAutoSend[chatId] ?? null) : null,
  );
}

/** This chat's parked rows in send order, armed or not, or undefined. */
export function useParkedTurns(
  chatId: string | null | undefined,
): ParkedTurn[] | undefined {
  return useWorkspaceStore((s) => (chatId ? s.parkedTurns[chatId] : undefined));
}

/** One-shot append-to-composer hand-off (⌥+click element), or null. */
export function usePendingComposerAppend(): WorkspaceState["pendingComposerAppend"] {
  return useWorkspaceStore((s) => s.pendingComposerAppend);
}

/** The full chat-thread list. Re-renders on any chat mutation — use only
 *  in list/grouping surfaces (sidebar, tab strip); prefer {@link useChatById}
 *  when you only care about one chat. */
export function useChats(): ChatThread[] {
  return useWorkspaceStore((s) => s.chats);
}

/** A single chat by id (stable reference until THAT chat changes), or null.
 *  Unrelated chat mutations preserve this chat's object identity, so the
 *  subscriber doesn't re-render on sibling-chat churn. */
export function useChatById(
  chatId: string | null | undefined,
): ChatThread | null {
  return useWorkspaceStore((s) =>
    chatId ? (s.chats.find((c) => c.id === chatId) ?? null) : null,
  );
}

/** The ACTIVE worktree's Workbench tab list. Re-renders only when this
 *  worktree's tabs change or the active worktree switches — selectWorkbench
 *  returns a stable slice reference per scope, so Object.is suppresses the
 *  rest. */
export function useWorkbenchTabs(): WorkbenchTab[] {
  return useWorkspaceStore((s) => selectWorkbench(s).tabs);
}

/** The active Workbench tab id for the active worktree, or null. */
export function useActiveWorkbenchTabId(): string | null {
  return useWorkspaceStore((s) => selectWorkbench(s).activeId);
}

/** Recently visited Browser pages for the active workspace, newest first. */
export function useRecentWorkbenchBrowsers(): WorkbenchScopeState["recentBrowsers"] {
  return useWorkspaceStore((s) => selectWorkbench(s).recentBrowsers);
}

/** A single per-message edit-draft by `${chatId}:${messageId}` key. */
export function useEditComposerDraft(key: string): EditDraftStash | undefined {
  return useWorkspaceStore((s) => s.editComposerDrafts[key]);
}
