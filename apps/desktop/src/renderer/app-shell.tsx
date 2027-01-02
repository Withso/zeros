import { hasPendingCloudChatEdit, hasPendingCloudChatReopen, onCloudChatEditFallback } from "./state/cloud-chat-edits";
import { LocalCommandApprovalHost } from "./features/agent/local-command-approvals";
import { NotifyUserHost } from "./features/agent/notify-user-host";
import { subscribeChatSnapshots } from "./state/chat-snapshot-subscription";

import React, { useEffect, useRef } from "react";
import { CloudWorkspaceLifecycle } from "./state/cloud-workspace-lifecycle";
import {
  canBackgroundSyncCloudWorkspace,
  cloudWorkspaceDocumentById,
  refreshCloudWorkspaceTitleSoon,
} from "./state/cloud-workspace-catalog";
import { parseCloudWorkspaceKey } from "./platform/bridge/cloud-workspace-key";
import { TeamSharingAccessEnded, useWorkspaceAccessEnded } from "./shell/team-sharing-access-ended";
import { WorkspaceErrorBoundary } from "./shell/workspace-error-boundary";
import { cloudWorkspaceDocumentTitle, isNamedChatTitle } from "./shared/lib/workspace-name";
import { isCloudWorkspace } from "./platform/bridge/cloud-workspace-key";
import {
  useChats,
  useActiveChatId,
  useActivePage,
  useActiveRepoId,
  useCreateWorkspaceProjectId,
  useWorkspaceDispatch,
  useWorkspaceStore,
  type ChatThread,
} from "./state/store";
import { resolveBootActiveChatId } from "./state/boot-active-chat";
import { rowToThread, threadToRow } from "./state/chat-row-wire";
import { ChatEngineMirror } from "./state/chat-engine-mirror";
import { useAddChildSessionHotkey } from "./shell/use-add-child-session-hotkey";
import { useCopyChatHotkey } from "./shell/use-copy-chat-hotkey";
import { useForkChatHotkey } from "./shell/use-fork-chat-hotkey";
import { useArchiveWorkspaceHotkey } from "./shell/use-archive-workspace-hotkey";
import { useCopyLinkHotkey } from "./shell/use-copy-link-hotkey";
import { chatSyncMetrics } from "./state/chat-sync-metrics";
import { hydrateAiApiKey } from "./shared/lib/openai";
import { startPersonalPreferencesSync } from "./features/settings/personal-preferences-sync";
import { startAgentPreferencesSync } from "./features/settings/agent-preferences-sync";
import { startSettingsNoticesSync } from "./features/settings/settings-notices";
import { startAutoFix } from "./shell/pr/auto-fix";
import { startPullRequestOrganizations, startPullRequestReadings } from "./shell/pr/pull-request-readings";
import {
  BridgeProvider,
  useBridge,
  useExtensionConnected,
} from "./platform/bridge/use-bridge";
import {
  ensureEnvSecretsInVault,
  ensureSettingsTomlMigrated,
} from "./features/settings/migrate-legacy";
import { AgentSessionsProvider } from "./features/agent/sessions-provider";
import { startChatUnreadTracking } from "./features/agent/chat-unread";
import { startFileRuns } from "./features/command-runs/file-runs";
import { startCommandRuns } from "./features/command-runs/runs";
import { requestAiChatTitle } from "./features/agent/chat-title";
import { startChatTitleBackfill } from "./features/agent/chat-title-backfill";
import { LimitResumeController } from "./features/agent/limit-resume-controller";
import { bridgeChatTitleSeedsByOwner } from "./platform/bridge/workspace-bridge";
import { useAgentSessions } from "./features/agent/sessions-hooks";
import {
  getAgentsSnapshot,
  hasConfirmedAgents,
  loadAgents,
} from "./features/agent/agents-cache";
import { migrateDefaultModelSelection } from "./features/agent/model-favorites";
import { useFavoritesSync } from "./features/agent/connected-agent-models";
import { useAgentsSnapshot } from "./features/agent/agents-cache";
import { UpdateNotifications } from "./features/update/update-notifications";
import { RemoteAttention } from "./features/remote-hosts/remote-attention";
import { RemoteWorkspacesSync } from "./features/remote-hosts/remote-workspaces-sync";
import { CloudHandoutHost } from "./features/remote-hosts/cloud-handouts";
import { useDriveTab } from "./features/drive/drive-page";
import { useShellPage } from "./shell/use-shell-page";
import { useCopyLogsHotkey } from "./shell/use-copy-logs-hotkey";
import { useNewTabHotkeys } from "./shell/use-new-chat-hotkey";
import { useGoHomeHotkey } from "./shell/use-go-home-hotkey";
import { useOpenBrowserHotkey } from "./shell/use-open-browser-hotkey";
import { useShortcutsHotkey } from "./shell/use-shortcuts-hotkey";
import { ShortcutsPalette } from "./shell/shortcuts-palette";
import { CommandPaletteController } from "./shell/command-palette-controller";
import { useCommandPaletteHotkey } from "./shell/use-command-palette-hotkey";
import { FeedbackDialog } from "./shell/dialogs/feedback-dialog";
import { onFeedbackDialogRequest } from "./shell/feedback-controller";
import { onAppPaletteRequest, requestTextSearch } from "./shell/palette-requests";
import { FileSearch } from "./shell/file-search/file-search";
import { selectedWords } from "./shell/file-search/selected-words";
import { useFileSearchRequest } from "./shell/file-search/use-file-search-request";
import {
  nextWorkbenchColumnState,
  onWorkbenchCollapseRequest,
  onWorkbenchLayoutRequest,
  onWorkbenchRestoreRequest,
  onWorkbenchRevealRequest,
  persistedWorkbenchCollapsed,
  type WorkbenchColumnEvent,
  type WorkbenchColumnState,
} from "./shell/workbench/workbench-visibility-controller";
import { useToggleWorkbenchHotkey } from "./shell/workbench/use-toggle-workbench-hotkey";
import { useFeedbackHotkey } from "./shell/use-feedback-hotkey";
import { useWorkbenchHideFocusHandoff } from "./shell/workbench/workbench-hide-focus";
import { isFeedbackConfigured } from "./features/feedback/submit-feedback";
import { BrowserConfirmationController } from "./features/browser/browser-confirmation-controller";
import { AgentControlConfirmationController } from "./features/agent-control/agent-control-confirmation-controller";
import { ComputerUseController } from "./features/agent-control/computer-use-controller";
import { SimulatorController } from "./features/simulators/simulator-controller";
import { SimulatorAgentController } from "./features/simulators/simulator-agent-controller";
import { BrowserSessionController } from "./features/browser/browser-session-controller";
import { BrowserSessionNoticeController } from "./features/browser/browser-session-notices";
import { TabDownloadController } from "./features/browser/tab-downloads";
import { KeepAwakeController } from "./features/settings/keep-awake-controller";
import { QuitConfirmController } from "./features/settings/quit-confirm-setting";
import { AppSidebar } from "./shell/app-sidebar";
import { useMachineWorkspaceList } from "./features/remote-hosts/machine-workspaces";
import { RemoteComputerExpired, useRemoteComputerExpired } from "./features/remote-hosts/remote-computer-expired";
import { openRemoteWorkspace } from "./features/remote-hosts/open-remote-workspace";
import { toggleBothSides, useBothSidesToggle } from "./shell/both-sides";
import { useSidebarCollapsed } from "./shell/sidebar-collapsed";
import { useMenuAppCommands } from "./shell/menu-app-commands";
import { useGitShortcutKeys, useGitShortcutTarget } from "./shell/use-git-shortcut-keys";
import { useRemoteCheckout } from "./shell/pr/remote-checkout";
import { repositoryOriginUrl } from "./shell/workbench/repository-switcher";
import { ShellFrame } from "./shell/shell-frame";
import { DataGate } from "./shell/data-unavailable";
import { sidebarPeekShown, toggleSidebar, useSidebarPeekPhase } from "./shell/sidebar-peek";
import { ShellTabStrip } from "./shell/shell-tab-strip";
import { recordShellTabWorkbench } from "./shell/shell-tabs-store";
import { ConversationPane } from "./shell/conversation/conversation-pane";
import { WorkbenchPane } from "./shell/workbench/workbench-pane";
import { useWorkspacePrSync } from "./shell/pr/use-workspace-pr-sync";
import { useMergedArchiveCoordinator } from "./shell/pr/merged-archive";
import { useProjectCapabilitiesRefresh } from "./shell/use-project-capabilities-refresh";
import { useEditHistoryMenu } from "./shell/use-edit-history-menu";
import { isRemoteChatRow, isRemoteDestinationValue } from "./state/remote-destination";
import { workspaceIsReadOnly } from "./state/workspace-history";
import { useCloudFolderIsReader } from "./state/cloud-workspace-creators";
import {
  AddProjectProvider,
  useAddProject,
} from "./shell/add-project-provider";
import { PROJECT_DROP_CLS, useProjectFolderDrop } from "./shell/project-folder-drop";
import { DispatcherPage } from "./shell/dispatcher/dispatcher-modal";
import { useActiveWorkspace } from "./state/use-active-workspace";
import { LocalLinkNavigation } from "./shell/local-link-navigation";
import { useProjects } from "./state/use-projects";
import { useCloudListPending } from "./state/cloud-list-pending";
import { SettingsPage } from "./features/settings/settings-page";
import { DashboardPage } from "./features/dashboard/dashboard-page";
import { CustomizePage } from "./features/agent-extensions/customize-page";
import { AutomationsPage } from "./features/automations/automations-page";
import { BotsPage, BotsSidebarSlot } from "./features/bots/bots-page";
import { RepoPage } from "./features/repositories/repo-page";
import { usePublishRepositoryIconProjects, useWarmAutomaticRepositoryIcons } from "./features/repositories/repository-icons";
import { onMenuHelp, onProjectChanged } from "./platform/app";
import {
  loadStickyDefaults,
  saveStickyDefaults,
} from "./shell/sticky-defaults";
import { isEditableHotkeyTarget } from "./shell/editable-target";
import { useShortcut } from "./state/shortcuts";
import { getSetting, setSetting } from "./platform/settings";
import {
  useInviteDeepLink,
  clearPendingInviteToken,
} from "./features/team/invite-link";
import {
  requestTeamResync,
  useTeamEngineSync,
} from "./features/team/team-sync";
import { refreshTeams, useActiveOrganization } from "./features/team/team-store";
import { useAuth } from "./features/auth";
import { McpSignInNotifications } from "./features/agent-extensions/mcp-sign-in-notifications";
import { requestUserSettingsSection } from "./features/settings/settings-navigation";
import { requestAccountSessions } from "./features/settings/account-sessions-group";
import { getStoredAuthUser } from "./features/auth/auth-store";
import { accountSessionKey } from "./features/team/control-plane";
import { nativeListen } from "./platform/runtime";
import { listenForMediaSaves } from "./shell/media-saved-toast";
import { rememberProject } from "./platform/recent-projects";
import {
  dbReplaceAllChats,
  dbClearChatProviderIdentity,
} from "./features/agent/agent-history-client";
import {
  persistChatRowsWithBestEffortIdentityClears,
  providerIdentityClearForTransition,
} from "./features/agent/chat-provider-identity-persistence";
import {
  loadScrollPositions,
  pruneScrollPositions,
} from "./features/agent/device-local";
import { useSessionsStore } from "./features/agent/sessions-store";
import {
  claimAgentPrewarmForEngineSession,
  prewarmAgentOnce,
  resetAgentPrewarmForEngineSession,
} from "./features/agent/agent-prewarm-singleflight";
import { AnalyticsBoot } from "./platform/observability/analytics/boot";
import { AppearanceProvider } from "./shared/theme/provider";
import { getVariant, setPrefs } from "./shared/theme/store";
import { AuthProvider, AuthGate } from "./features/auth";
import { toast, Toaster } from "./shared/ui/primitives/elements";
import { archivedSyncCleanupMessage, keepArchivedSyncFiles, removeArchivedSyncFiles, watchArchivedSyncCleanups } from "./platform/workspace-sync";
import { Button } from "./shared/ui/primitives/button";
import { ReassignDialogHost } from "./features/team/reassign-dialog";
import { LinkFilesDialogHost } from "./shell/file-links/link-files-dialog";
import { ForkToWorkspaceDialogHost } from "./features/agent/fork-to-workspace-dialog";
import { TooltipProvider } from "./shared/ui/primitives/tooltip";
import { useInstantViewSwitch } from "./shared/ui/use-instant-view-switch";
import {
  useRetainedViewKeys,
} from "./shell/use-retained-view-keys";
import { useGitRefreshCoordinator } from "./shell/use-git-refresh-key";
import { GithubAppNotifications } from "./platform/bridge/github-app-notifications";

// Shared with the repo-removal path so both reconcile exactly the same keys; a
// drifted key would resurrect deleted chats on reload.
import {
  CHATS_BACKUP_KEY,
  CHATS_STORAGE_KEY,
  CHATS_TOMBSTONE_KEY,
} from "./state/chats-local-cache";

import { popoverBoundaryProps } from "@/renderer/shared/ui/popover-boundary";
import { persistWorkspaceChatCache } from "./state/cloud-chat-cache";
import { accountPresentationGeneration } from "./platform/account-presentation-cache";
import { installAccountPresentationIdentity } from "./state/account-presentation";
import { localTranscriptCache } from "./state/local-transcript-cache";
import { retainTranscriptSummaries } from "./features/agent/use-chat-transcript-summaries";
import { retainKnownEmptyLocalChats } from "./features/agent/fresh-local-chats";

// Device-local scroll positions must exist before the first chat layout effect;
// a passive ChatsPersistence effect is already too late and causes a visible
// snap-to-bottom followed by restoration. This cache read is synchronous,
// validated by the sessions store, and does no bridge/native work.
try {
  useSessionsStore.getState().seedScrollPositions(loadScrollPositions());
} catch (err) {
  console.warn("[Zeros] scroll-position boot hydration failed:", err);
}

function PreWarmAgents() {
  const chats = useChats();
  const activeChatId = useActiveChatId();
  const sessions = useAgentSessions();
  const engineReady = useExtensionConnected();

  const warmAll = React.useCallback(async () => {
    try {
      // A confirmed stale-while-revalidate snapshot is enough to choose which
      // providers to initialize. Do not turn every engine reconnect into a
      // synchronous auth/version probe sweep: those provider subprocesses and
      // utility canaries otherwise compete with the active chat's cold resume.
      // A genuinely fresh data dir still loads the registry here; settled chat
      // and Settings surfaces refresh an existing snapshot later.
      const snapshot = getAgentsSnapshot();
      const registry =
        snapshot && hasConfirmedAgents()
          ? snapshot
          : await loadAgents((force) => sessions.listAgents(force));
      // Chat rows can name agents the registry no longer has (deprecated ids,
      // terminal-only agents such as amp); never init those.
      const registryIds = new Set(registry.map((a) => a.id));

      const order: string[] = [];
      const active = chats.find((c) => c.id === activeChatId);
      if (active?.agentId && registryIds.has(active.agentId)) {
        order.push(active.agentId);
      }
      for (const c of chats) {
        if (
          c.agentId &&
          registryIds.has(c.agentId) &&
          !order.includes(c.agentId)
        ) {
          order.push(c.agentId);
        }
      }
      for (const a of registry) {
        if (a.authenticated === true && !order.includes(a.id)) order.push(a.id);
      }

      // warmAgentIds clears on disposeAll (engine restart), so a focus re-warm only
      // retries agents that need it.
      const warm = useSessionsStore.getState().warmAgentIds;
      const needsWarm = order.filter((id) => !warm.has(id));
      if (needsWarm.length === 0) return;

      await Promise.all(
        needsWarm.map((id) =>
          prewarmAgentOnce(id, sessions.initAgent).catch((err) => {
            // Best-effort: log at debug and let the next prompt surface a real failure
            // through ensureSession.
            console.debug(
              `[Zeros] prewarm initAgent failed for ${id}:`,
              err instanceof Error ? err.message : err,
            );
          }),
        ),
      );
    } catch {
      /* registry unreachable — real session flow still recovers */
    }
  }, [sessions, chats, activeChatId]);

  // One warmup per engine session. The claim lives in
  // agent-prewarm-singleflight's renderer-global state, because Vite re-evaluates
  // an edited module, and resets only when the engine dies.
  useEffect(() => {
    if (!engineReady) {
      resetAgentPrewarmForEngineSession();
      return;
    }
    if (!claimAgentPrewarmForEngineSession()) return;
    void warmAll();
  }, [engineReady, warmAll]);

  // Re-warm on focus, throttled: while backgrounded, the engine may have cycled or
  // agents exited on idle. warmAll skips warm agents, so this is usually a no-op.
  useEffect(() => {
    if (!engineReady) return;
    let lastRun = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastRun < 10_000) return;
      lastRun = now;
      void warmAll();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [engineReady, warmAll]);

  return null;
}

/** The OpenAI API key lives in the macOS keychain, not localStorage, so it is
 *  merged into AiSettings a tick after boot. */
function HydrateAiApiKey() {
  const dispatch = useWorkspaceDispatch();
  useEffect(() => {
    let cancelled = false;
    hydrateAiApiKey(useWorkspaceStore.getState().aiSettings).then(
      (hydrated) => {
        if (cancelled) return;
        if (
          hydrated.apiKey &&
          hydrated.apiKey !== useWorkspaceStore.getState().aiSettings.apiKey
        ) {
          dispatch({ type: "SET_AI_SETTINGS", settings: hydrated });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

/** Marks chats unread when their agent finishes off screen, for the whole
 *  app session (chat-unread.ts). */
function ChatUnreadTracking() {
  useEffect(() => startChatUnreadTracking(), []);
  return null;
}

/** Hears what the commands of replies and files print, for the whole app session. */
function CommandRuns() {
  useEffect(() => startCommandRuns(), []);
  useEffect(() => startFileRuns(), []);
  return null;
}

/** Names Untitled Local chats that are not on screen — agent-started tabs,
 *  background tabs, long reopened chats (chat-title-backfill.ts). The chat
 *  surface names the one in view; both share one deduplicated request. */
function ChatTitleBackfill() {
  const bridge = useBridge();
  const dispatch = useWorkspaceDispatch();
  useEffect(() => {
    if (!bridge || bridge.executionIdentity.kind !== "local") return;
    return startChatTitleBackfill({
      getChats: () => useWorkspaceStore.getState().chats,
      subscribeChats: (listener) =>
        useWorkspaceStore.subscribe((state, previous) => {
          if (state.chats !== previous.chats) listener();
        }),
      onDbChanged: (listener) => bridge.on("DB_CHANGED", listener),
      connected: () => bridge.status === "connected",
      seeds: (chatIds) => bridgeChatTitleSeedsByOwner(bridge, chatIds),
      request: requestAiChatTitle,
      dispatch,
    });
  }, [bridge, dispatch]);
  return null;
}

/** Revalidate the synchronous chat boot snapshot against the engine and mirror
 *  later mutations. SQLite is the durable source of truth; the localStorage
 *  copy only paints chrome without a round-trip on cold start. Rows merge by
 *  updatedAt and engine writes wait for the first pull, so a stale boot cache
 *  cannot overwrite newer rows. */
function ChatsPersistence() {
  const cacheGeneration = accountPresentationGeneration();
  const chats = useChats();
  const activeChatId = useActiveChatId();
  const dispatch = useWorkspaceDispatch();
  const bridge = useBridge();
  const mirror = React.useMemo(() => new ChatEngineMirror({
    persist: async (rows, previous) => {
      const identityClears = rows.flatMap((row) => {
        const clear = providerIdentityClearForTransition(
          previous.get(row.id),
          row,
        );
        return clear ? [clear] : [];
      });
      // A cloud chat that was just named names its workspace on the control
      // plane once the worker mirrors it; Local's engine does so on this write.
      const namedCloudWorkspaces = rows.flatMap((row) => {
        const target = parseCloudWorkspaceKey(row.folder);
        return target && row.kind !== "terminal" && !row.archived &&
          isNamedChatTitle(row.title) && !isNamedChatTitle(previous.get(row.id)?.title)
          ? [target]
          : [];
      });
      // Same-agent NULL upserts ordinarily preserve an engine-learned binding,
      // which protects against stale renderer/remote snapshots. An intentional
      // renderer transition from a known binding to none therefore needs an
      // explicit compare-and-clear first. The resume-id guard makes a delayed
      // reset harmless if the engine has already learned a newer binding.
      const failedIdentityClears =
        await persistChatRowsWithBestEffortIdentityClears(
          rows.map(threadToRow),
          identityClears,
          dbClearChatProviderIdentity,
          dbReplaceAllChats,
        );
      for (const target of namedCloudWorkspaces) refreshCloudWorkspaceTitleSoon(target);
      if (failedIdentityClears.length === 0) return;
      console.warn(
        `[Zeros] ${failedIdentityClears.length} provider identity clear${
          failedIdentityClears.length === 1 ? "" : "s"
        } could not be confirmed; chat metadata was still saved.`,
      );
    },
    hasPendingEdit: hasPendingCloudChatEdit,
    hasPendingReopen: hasPendingCloudChatReopen,
    canSyncCloud: canBackgroundSyncCloudWorkspace,
    metrics: chatSyncMetrics,
    warn: (message, error) => console.warn(message, error),
  }), []);
  const pushRowsToEngine = React.useCallback((candidates: ChatThread[]) => mirror.push(candidates), [mirror]);

  // A close the control plane refused as busy keeps today's path: hand the
  // closed row back to this mirror, which carries it to the worker as before.
  useEffect(() => onCloudChatEditFallback((chatId) => {
    const row = useWorkspaceStore.getState().chats.find((chat) => chat.id === chatId);
    if (row) pushRowsToEngine([row]);
  }), [pushRowsToEngine]);

  // Each backend confirms independently. A Local restart keeps the cloud
  // subscription installed and closes only Local's read-before-write gate.
  useEffect(() => {
    mirror.reset();
    if (!bridge) return;
    return subscribeChatSnapshots({
      bridge,
      onLocalReadinessChange: () => mirror.localReadinessLost(),
      onError: error => console.warn("[Zeros] Chat reconciliation failed:", error),
      onSnapshot: snapshot => {
        if (cacheGeneration !== accountPresentationGeneration()) return;
        const before = useWorkspaceStore.getState();
        const reconciled = mirror.reconcile(before.chats, snapshot);

        // This is now the exact last-confirmed boot snapshot. If it is empty,
        // clear the recovery copy and record the empty tombstone immediately;
        // otherwise a quit inside the generic 5s transient-empty debounce could
        // resurrect an engine-deleted chat on the next first paint.
        persistWorkspaceChatCache(CHATS_STORAGE_KEY, reconciled.chats, cacheGeneration, before.activeChatId);
        persistWorkspaceChatCache(CHATS_BACKUP_KEY, reconciled.chats, cacheGeneration, before.activeChatId);
        setSetting(CHATS_TOMBSTONE_KEY, reconciled.chats.length === 0);

        if (reconciled.chats !== before.chats ||
            (before.pendingChatHydrationFolder && (isCloudWorkspace(before.pendingChatHydrationFolder) ? snapshot.confirmedCloudWorkspaces?.includes(before.pendingChatHydrationFolder) : snapshot.confirmedLocalChats !== false)) ||
            (before.pendingWorkspaceValidationFolder && snapshot.confirmedCloudWorkspaces?.includes(before.pendingWorkspaceValidationFolder))) {
          const activeStillExists =
            before.activeChatId !== null &&
            reconciled.chats.some((chat) => chat.id === before.activeChatId);
          dispatch({
            type: "HYDRATE_CHATS",
            chats: reconciled.chats,
            confirmedCloudWorkspaces: snapshot.confirmedCloudWorkspaces ?? [],
            confirmedLocalChats: snapshot.confirmedLocalChats,
            deletedChatIds: reconciled.removedIds,
            activeChatId: activeStillExists || isRemoteDestinationValue(before.lastWorkspaceFolder)
              ? before.activeChatId
              : resolveBootActiveChatId(reconciled.chats, before.activeChatId, {
                  lastWorkspaceFolder: before.lastWorkspaceFolder,
                  activeChatByFolder: before.activeChatByFolder,
                  confirmedCloudWorkspaces: snapshot.confirmedCloudWorkspaces,
                  confirmedLocalChats: snapshot.confirmedLocalChats,
                }),
          });
        }
        pushRowsToEngine(reconciled.rowsToPush);
        // Housekeeping: drop device-local scroll offsets for chats that no
        // longer exist in the authoritative list (deleted; archived rows are
        // still present and keep theirs). Guarded inside pruneScrollPositions
        // against an empty list so a transient hiccup can't wipe the doc.
        pruneScrollPositions(new Set(reconciled.chats.map((chat) => chat.id)));
        // The Local transcript cache follows the same authoritative list once
        // Local has confirmed it: deleted chats (here or on another device)
        // and removed repositories leave no cached transcript behind.
        if (snapshot.confirmedLocalChats !== false) {
          const known = new Set(reconciled.chats.map((chat) => chat.id));
          localTranscriptCache.retain((chatId) => known.has(chatId));
          retainTranscriptSummaries((chatId) => known.has(chatId));
          retainKnownEmptyLocalChats((chatId) => known.has(chatId));
        }
      },
    });
  }, [bridge, dispatch, mirror, pushRowsToEngine, cacheGeneration]);

  // Persist on change. The tombstone needs a non-empty → empty transition that
  // lasts 5 s: a transient empty list (workspace swap, reducer race) must not
  // block backup recovery or wipe the sidebar. Backup writes are additive, so
  // they stay immediate.
  const prevChatsLengthRef = useRef<number | null>(null);
  const prevChatsRef = useRef<Map<string, ChatThread> | null>(null);
  const tombstoneTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (cacheGeneration !== accountPresentationGeneration()) return;
    persistWorkspaceChatCache(CHATS_STORAGE_KEY, chats, cacheGeneration, activeChatId);
    // A chat that left the list is only forgotten here, never deleted: the list
    // can be incomplete, or empty for a moment.
    const current = new Map(chats.map((c) => [c.id, c] as const));
    if (chats.length > 0 && prevChatsRef.current) {
      for (const [id, prior] of prevChatsRef.current) {
        if (current.has(id)) continue;
        mirror.removed(prior);
      }
    }
    prevChatsRef.current = current;
    // Mirror the (remaining) chats to the engine — the durable copy. Fire-and-
    // forget; the LS write above is the renderer's instant ack, the engine catches
    // up next tick. On failure the next mutation retries the full list.
    mirror.pushAhead(chats);
    if (chats.length > 0) {
      persistWorkspaceChatCache(CHATS_BACKUP_KEY, chats, cacheGeneration, activeChatId);
      setSetting(CHATS_TOMBSTONE_KEY, false);
      if (tombstoneTimerRef.current !== null) {
        window.clearTimeout(tombstoneTimerRef.current);
        tombstoneTimerRef.current = null;
      }
      prevChatsLengthRef.current = chats.length;
      return;
    }
    // chats.length === 0 below.
    const prev = prevChatsLengthRef.current;
    prevChatsLengthRef.current = 0;
    if (prev === null || prev === 0) {
      // Empty → empty: before hydrate, or a fresh install. Leave the tombstone alone.
      return;
    }
    // Non-empty → empty. Schedule a tombstone write after the debounce.
    // Cancelled in the non-empty branch above if chats reappear.
    if (tombstoneTimerRef.current === null) {
      tombstoneTimerRef.current = window.setTimeout(() => {
        setSetting(CHATS_TOMBSTONE_KEY, true);
        tombstoneTimerRef.current = null;
      }, 5000);
    }
  }, [chats, mirror, cacheGeneration, activeChatId]);

  useEffect(() => {
    // Mirror the active chat's picker state into sticky defaults so the next
    // "+ New Agent" starts the same way. Without an active chat (New Agent was just
    // clicked), the prior sticky defaults stay in charge.
    if (activeChatId) {
      const active = chats.find((c) => c.id === activeChatId);
      // A chat on another computer runs with choices of its own there.
      if (active && !isRemoteChatRow(active)) {
        saveStickyDefaults({
          agentId: active.agentId,
          folder: active.folder || null,
          model: active.model,
          effort: active.effort,
          permissionMode: active.permissionMode,
        });
      }
    }
  }, [activeChatId, chats]);

  return null;
}

/** A project-folder change respawns the engine on a new port. Swap in place
 *  without a reload: drop sessions (they reference the dead engine's
 *  executionIds; provider bindings resume later), reconnect the bridge, and
 *  bump projectGeneration so project-scoped consumers rerun. Late callbacks
 *  from the old engine are dropped: its socket is closed and disposeAll()
 *  wiped the executionId map. */
function ReloadOnProjectChange() {
  const sessions = useAgentSessions();
  const bridge = useBridge();
  const dispatch = useWorkspaceDispatch();
  useEffect(
    () => (bridge ? startPersonalPreferencesSync(bridge) : undefined),
    [bridge],
  );
  useEffect(
    () => (bridge ? startAgentPreferencesSync(bridge) : undefined),
    [bridge],
  );
  useEffect(
    () => (bridge ? startSettingsNoticesSync(bridge) : undefined),
    [bridge],
  );
  useEffect(
    () => (bridge ? startPullRequestReadings(bridge) : undefined),
    [bridge],
  );
  useEffect(() => (bridge ? startAutoFix(bridge) : undefined), [bridge]);
  useEffect(
    () => (bridge ? startPullRequestOrganizations(bridge) : undefined),
    [bridge],
  );

  // Import legacy localStorage settings into the engine's TOML files at app boot,
  // not only when Settings opens. The personal repo file is created only after
  // local exclusion is established. Flag-guarded and merged under existing
  // values engine-side, so every bridge change may call it.
  useEffect(() => {
    void ensureSettingsTomlMigrated(bridge);
    // One-time import of legacy 🔒 env secrets (`env::<NAME>` + the [env]
    // sentinel rows) into the Keychain env vault — without it those variables
    // silently stopped reaching agents when the old courier was removed.
    void ensureEnvSecretsInVault(bridge);
  }, [bridge]);

  // Normalize the pre-redesign default-agent + per-family favorite pair into
  // the one atomic model selection. This is the ONLY writer of that migration:
  // getFavoriteSelection() is read during render by every model surface, so it
  // stays pure and simply recomputes the legacy answer until this lands.
  useEffect(() => {
    migrateDefaultModelSelection();
  }, []);
  // Starter favorites and the Default stamp follow which agents are connected.
  useFavoritesSync(useAgentsSnapshot());

  useEffect(() => {
    let unlisten: (() => void) | null = null;

    // Recents come only from explicit user action. The engine always boots into
    // some cwd (the dev repo or ~/.zeros/default-project), and seeding that would
    // resurrect entries the user cleared.

    onProjectChanged((payload) => {
      console.log("[Zeros] project changed", payload);
      rememberProject(payload.root);
      sessions.disposeAll();
      // Clear only the folder hint: the next "+ New Agent" uses the new engine root,
      // while agent, model, effort and permission carry over.
      saveStickyDefaults({ ...loadStickyDefaults(), folder: null });
      dispatch({ type: "BUMP_PROJECT_GENERATION" });
      // Not awaited: status moves to "connecting" at once and consumers follow
      // useBridgeStatus.
      void bridge?.forceReconnect();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [sessions, bridge, dispatch]);
  return null;
}

const WORKBENCH_COLLAPSED_KEY = "column-3-collapsed"; // gitleaks:allow — localStorage key name

// The window's ground is the sidebar's colour: the title bar and sidebar sit
// on it, and the page sits in the island panel (shell/shell-frame.tsx).
const APP_ROOT_CLS =
  "fixed inset-0 flex flex-col overflow-hidden bg-nav-bg font-sans text-sm text-fg1";

function ShellRouter() {
  // Courier the team settings layer into the engine (on connect, every
  // 15 min, and on demand after settings/membership changes). Lives here
  // because it needs the bridge (BridgeProvider is inside AppShellBody).
  useTeamEngineSync();
  const active = useActiveWorkspace();
  const activeReader = useCloudFolderIsReader(active.workspace?.path ?? active.folder);
  const workspaceToolsAvailable = !active.loading && !workspaceIsReadOnly(active.workspace) && !activeReader;

  // One persisted Workbench collapse for every workspace, changed only by the
  // user's toggle (window chrome or ⌥⌘B).
  const [workbenchColumn, setWorkbenchColumn] = React.useState<WorkbenchColumnState>(
    () => ({
      collapsed: getSetting<boolean>(WORKBENCH_COLLAPSED_KEY, false),
      hiddenByFloat: false,
    }),
  );
  const workbenchCollapsed = workbenchColumn.collapsed;
  const updateWorkbenchColumn = React.useCallback(
    (event: WorkbenchColumnEvent) => {
      // A tab switch restores its tab's column before the new destination
      // opens, while the outgoing one may still lack workspace tools.
      if (!workspaceToolsAvailable && event !== "tab-open" && event !== "tab-closed") return;
      setWorkbenchColumn((previous) => {
        const next = nextWorkbenchColumnState(previous, event);
        if (next === previous) return previous;
        setSetting(WORKBENCH_COLLAPSED_KEY, persistedWorkbenchCollapsed(next));
        return next;
      });
    },
    [workspaceToolsAvailable],
  );
  const noteWorkbenchToggle = useWorkbenchHideFocusHandoff(workbenchCollapsed);
  const toggleWorkbench = React.useCallback(() => {
    noteWorkbenchToggle();
    updateWorkbenchColumn("toggle");
  }, [noteWorkbenchToggle, updateWorkbenchColumn]);
  const revealWorkbench = React.useCallback(
    () => updateWorkbenchColumn("reveal"),
    [updateWorkbenchColumn],
  );
  // Floating a Browser preview over the chat hides the column it came from;
  // closing the last float brings it back unless the user changed it since.
  React.useEffect(
    () => onWorkbenchCollapseRequest(() => updateWorkbenchColumn("float")),
    [updateWorkbenchColumn],
  );
  React.useEffect(
    () => onWorkbenchRestoreRequest(() => updateWorkbenchColumn("floats-closed")),
    [updateWorkbenchColumn],
  );
  React.useEffect(
    () => onWorkbenchRevealRequest(() => updateWorkbenchColumn("reveal")),
    [updateWorkbenchColumn],
  );
  // Each workspace tab keeps the side column the way it was left.
  React.useEffect(
    () => onWorkbenchLayoutRequest((collapsed) => updateWorkbenchColumn(collapsed ? "tab-closed" : "tab-open")),
    [updateWorkbenchColumn],
  );
  React.useEffect(() => {
    recordShellTabWorkbench(workbenchCollapsed);
  }, [workbenchCollapsed]);

  useToggleWorkbenchHotkey(toggleWorkbench);

  // Zeros → Settings… (⌘,) and the View menu's panel toggles.
  const dispatchMenuCommand = useWorkspaceDispatch();
  useMenuAppCommands({
    openSettings: () => dispatchMenuCommand({ type: "SET_ACTIVE_PAGE", page: "settings" }),
    toggleSidebar,
    toggleRightPanel: toggleWorkbench,
    toggleBothSides,
    searchText: () => requestTextSearch(selectedWords()),
  });

  // Git keys (⇧⌘P, ⇧⌘K, ⌥⌘L, ⇧⌘M, ⇧⌘X, ⇧⌘G, ⇧⌘C) act on the repository the
  // side panel's PR row shows.
  const activePage = useActivePage(), computer = useRemoteCheckout(active.repositoryWorkspace, workspaceToolsAvailable && activePage === "workspace");
  const gitShortcutWorkspace = computer?.workspace ?? active.repositoryWorkspace;
  const gitShortcutTarget = React.useMemo(
    () =>
      workspaceToolsAvailable && gitShortcutWorkspace && gitShortcutWorkspace.kind !== "design"
        ? {
            workspace: gitShortcutWorkspace,
            originUrl: computer ? computer.originUrl : repositoryOriginUrl(active.workspace, gitShortcutWorkspace, active.project?.originUrl ?? null),
          }
        : null,
    [workspaceToolsAvailable, gitShortcutWorkspace, computer, active.workspace, active.project?.originUrl],
  );
  useGitShortcutKeys(useGitShortcutTarget(gitShortcutTarget, activePage === "workspace"));

  // Toggle theme flips the resolved variant, not the stored mode: with the OS in
  // dark mode, "system" and "dark" look identical, so cycling modes could look dead.
  useShortcut("toggle-theme", () => setPrefs({ mode: getVariant() === "dark" ? "light" : "dark" }), {
    // Skipped inside editable surfaces, but pass through a focused
    // terminal (see apps/desktop/src/renderer/shell/editable-target.ts).
    when: (event) => !isEditableHotkeyTarget(event.target),
  });

  // Send feedback opens the app's single feedback dialog; other surfaces summon it
  // through feedback-controller.
  const [feedbackOpen, setFeedbackOpen] = React.useState(false);
  React.useEffect(
    () => onFeedbackDialogRequest(() => setFeedbackOpen(true)),
    [],
  );
  useFeedbackHotkey(() => setFeedbackOpen(true));

  const [palette, setPalette] = React.useState<"commands" | "files" | "text" | "shortcuts" | null>(null);
  const toggleShortcuts = React.useCallback(
    () => setPalette((prev) => prev === "shortcuts" ? null : "shortcuts"),
    [],
  );
  useShortcutsHotkey(toggleShortcuts);
  // Either key closes an open command palette, whichever one opened it.
  const toggleCommands = React.useCallback(
    () => setPalette((prev) => prev === "commands" || prev === "files" ? null : "commands"),
    [],
  );
  const toggleFileSearch = React.useCallback(
    () => setPalette((prev) => prev === "commands" || prev === "files" ? null : "files"),
    [],
  );
  useCommandPaletteHotkey(toggleCommands, toggleFileSearch);
  const textSearch = useFileSearchRequest(palette === "text", React.useCallback(() => setPalette("text"), []));
  // The sidebar's Search and Help buttons, and the menu bar's Help menu.
  React.useEffect(() => onAppPaletteRequest(setPalette), []);
  React.useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void onMenuHelp((item) => {
      if (item === "shortcuts") setPalette("shortcuts");
      else if (isFeedbackConfigured()) setFeedbackOpen(true);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  // ⇧⌘H goes Home from every page, Settings included.
  useGoHomeHotkey();

  // ⇧⌘L copies the scrubbed log tail on desktop.
  useCopyLogsHotkey();

  // Every route flows through MainShellBody so the app sidebar is the one
  // constant across the workspace view and the Home sub-pages (Dashboard /
  // Customize / repository pages / Create). Settings fills the sidebar's
  // column with its own section nav and a Back row.
  return (
    <div className={APP_ROOT_CLS}>
      <BrowserSessionController
        onRevealBrowser={revealWorkbench}
        workbenchCollapsed={workbenchCollapsed}
      />
      <BrowserSessionNoticeController />
      <TabDownloadController />
      <SimulatorAgentController onRevealWorkbench={revealWorkbench} />
      {/* AddProjectProvider wraps the shell so File → Open Folder and its
          dialogs stay available from every Home sub-page as well as the
          workspace view. */}
      <AddProjectProvider>
        <MainShellBody
          workbenchCollapsed={workbenchCollapsed}
          toggleWorkbench={toggleWorkbench}
          revealWorkbench={revealWorkbench}
        />
        {(palette === "commands" || palette === "files") && <CommandPaletteController
          initialCategory={palette === "files" ? "files" : "all"}
          onDismiss={() => setPalette(current => current === "commands" || current === "files" ? null : current)}
          onShowShortcuts={() => setPalette("shortcuts")}
          revealWorkbench={revealWorkbench}
          toggleWorkbench={toggleWorkbench}
        />}
        {palette === "text" && <FileSearch
          request={textSearch}
          onDismiss={() => setPalette(current => current === "text" ? null : current)}
          revealWorkbench={revealWorkbench}
        />}
      </AddProjectProvider>
      <ShortcutsPalette open={palette === "shortcuts"} onOpenChange={open => setPalette(current => open ? "shortcuts" : current === "shortcuts" ? null : current)} />
      <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} />
    </div>
  );
}

// Background coordinators render nothing. Each keeps its subscriptions (Git
// refresh keys, streaming chats) in its own leaf so they never re-render the shell.

/** One renderer-wide observer catches agent completions even while Workbench is
 *  collapsed, Home is visible, or read-only history replaces the workspace
 *  shell. Consumers remain ordinary key subscriptions. */
function GitRefreshCoordinator(): null {
  useGitRefreshCoordinator();
  return null;
}

/** Reveal a PR opened outside the engine (agent `gh pr create` / terminal): if
 *  the active workspace has no recorded prNumber, detect + backfill it so the
 *  Workbench PR-status island appears and the header "Create PR" button hides.
 *  A workspace of several repositories passes its current repository's
 *  workspace, under that repository's key and with its own pull request (the
 *  workspace's mark is non-null once any one has a pull request, which would
 *  stop discovery for the rest). */
function WorkspacePrSync({ workspace }: { workspace: Parameters<typeof useWorkspacePrSync>[0] }): null {
  useWorkspacePrSync(workspace);
  return null;
}

/** Notices PRs merged outside Zeros on any page and runs Archive on merge. */
function MergedArchiveCoordinator(): null {
  useMergedArchiveCoordinator();
  return null;
}

// History retains chats while keeping workspace tools and agent admission unmounted.
function MainShellBody({
  workbenchCollapsed,
  toggleWorkbench,
  revealWorkbench,
}: {
  workbenchCollapsed: boolean;
  toggleWorkbench: () => void;
  revealWorkbench: () => void;
}) {
  useProjectCapabilitiesRefresh();
  const { activePage } = useShellPage();
  const activeRepoId = useActiveRepoId();
  const createWorkspaceProjectId = useCreateWorkspaceProjectId();
  const { openProject, openGithubProject, quickStart } = useAddProject();
  const homeFolderDrop = useProjectFolderDrop();
  const {
    workspace: activeWorkspace,
    repositoryWorkspace: activeRepositoryWorkspace,
    folder: activeWorkspaceFolder,
    project: activeProject,
    loading: workspaceLoading,
  } = useActiveWorkspace();
  // A teammate's workspace this account only reads has no tools either.
  const activeReader = useCloudFolderIsReader(activeWorkspace?.path ?? activeWorkspaceFolder);
  // Team sharing 3A: this person lost access while the workspace was open; its chats and tools give way.
  const expiredComputer = useRemoteComputerExpired(activeWorkspaceFolder);
  const activeAccessEnded = useWorkspaceAccessEnded(activeWorkspace?.path ?? activeWorkspaceFolder);
  const historyOnly = workspaceIsReadOnly(activeWorkspace) || activeReader;
  const workspaceToolsAvailable = !workspaceLoading && !historyOnly;
  useOpenBrowserHotkey(
    activePage === "workspace" &&
      Boolean(activeWorkspaceFolder) &&
      workspaceToolsAvailable,
    revealWorkbench,
  );
  const shellSurfaceRef = useRef<HTMLDivElement | null>(null);
  useInstantViewSwitch(
    `${activePage}:${activeWorkspace?.id ?? activeRepoId ?? activeProject?.id ?? "none"}`,
    shellSurfaceRef,
  );
  const prSyncWorkspace = workspaceToolsAvailable ? activeRepositoryWorkspace ?? activeWorkspace : null;
  const { projects } = useProjects();
  useWarmAutomaticRepositoryIcons(projects);
  usePublishRepositoryIconProjects(projects);
  // ⌘T opens a chat; ⌘⇧T opens a terminal-agent tab when that feature is
  // enabled. Mounted here so neither shortcut fires from Settings.
  useNewTabHotkeys(activePage === "workspace" && workspaceToolsAvailable);
  useAddChildSessionHotkey(activePage === "workspace" && workspaceToolsAvailable);
  useForkChatHotkey(activePage === "workspace" && workspaceToolsAvailable);
  // Read-only history copies too, as the chat menus do.
  useCopyChatHotkey(activePage === "workspace");
  useCopyLinkHotkey(activeWorkspace, activePage === "workspace");
  useArchiveWorkspaceHotkey(activeWorkspace, activePage === "workspace" && !activeAccessEnded);
  // With no repositories, Home and the workspace page open the Create page
  // beside the sidebar (its start banners add the first repository); so does
  // the workspace page with nothing chosen. Routing only: the saved page is
  // unchanged, so adding a repository or opening a workspace returns to it.
  // Work on another computer needs no project on this Mac.
  const showWelcome = projects.length === 0 && !isRemoteDestinationValue(activeWorkspaceFolder);
  const nothingSelected = activePage === "workspace" && !activeWorkspaceFolder;
  const nothingToShow =
    (showWelcome && (activePage === "dashboard" || activePage === "workspace")) ||
    nothingSelected;
  // Not before the Cloud list of the organization on screen was read: until
  // then its repositories are unknown, and the page's own quiet placeholder stays.
  const cloudListPending = useCloudListPending();
  const opensCreate = nothingToShow && !cloudListPending;
  const workspacePending =
    activePage === "workspace" && (workspaceLoading || (nothingToShow && cloudListPending));
  // The Home sub-pages share one shell beside the app sidebar. "repo" is the
  // per-repo page (workspaces + settings) reached from a repository's settings
  // action; "customize" is agent capabilities (MCP now) scoped User / per-repo.
  const isHome =
    opensCreate ||
    activePage === "create" ||
    activePage === "dashboard" ||
    activePage === "customize" ||
    activePage === "bots" ||
    activePage === "automations" ||
    activePage === "drive" ||
    activePage === "settings" ||
    activePage === "repo";
  // The repo page's target, validated against the live project list — a
  // removed/stale id falls through to the Dashboard instead of a dead page.
  const activeRepoProject =
    activePage === "repo" && activeRepoId
      ? (projects.find((p) => p.id === activeRepoId) ?? null)
      : null;
  const activeHomePageId = isHome
    ? activePage === "create" || opensCreate
      ? "create"
      : activePage === "settings"
        ? "settings"
        : activePage === "customize"
          ? "customize"
          : activePage === "drive"
            ? "drive"
          : activePage === "bots"
            ? "bots"
          : activePage === "automations"
            ? "automations"
          : activeRepoProject
            ? "repo"
            : "dashboard"
    : null;
  // Five bounded Home wrappers retain navigation layout. Create's portal-heavy
  // composer mounts only while active below, so hidden menus/editors cannot
  // keep effects, focus, or overlays alive behind another surface.
  const homePageIdsToRender = useRetainedViewKeys(activeHomePageId, 5);
  // Keeps RepoPage's bounded per-repository deck alive while Dashboard or
  // Settings is visible; updated only by a valid repo route.
  const retainedRepoProjectRef = React.useRef(activeRepoProject);
  React.useLayoutEffect(() => {
    if (activeRepoProject) retainedRepoProjectRef.current = activeRepoProject;
  }, [activeRepoProject]);
  const retainedRepoProject = retainedRepoProjectRef.current;
  const repoProjectForDeck =
    activeRepoProject ??
    (retainedRepoProject &&
    projects.some((project) => project.id === retainedRepoProject.id)
      ? retainedRepoProject
      : null);
  // Avoid starting workspace-only keepers/PTY views for a session that opens
  // directly on Home; after the first workspace visit the shell stays alive.
  const workspaceShellRetainedRef = React.useRef(activePage === "workspace");
  React.useLayoutEffect(() => {
    if (activePage === "workspace") workspaceShellRetainedRef.current = true;
  }, [activePage]);
  const renderWorkspaceShell =
    !workspaceLoading &&
    !workspacePending &&
    !showWelcome &&
    (workspaceShellRetainedRef.current || activePage === "workspace");
  // Settings fills the sidebar column with its own section nav.
  const sidebarCollapsed = useSidebarCollapsed();
  const settingsActive = activeHomePageId === "settings";
  // Bots shows its own list in the sidebar column, in its own slot.
  const botsActive = activeHomePageId === "bots";
  const driveTab = useDriveTab(activeHomePageId === "drive", useActiveOrganization()?.isPersonal);
  // Home, Customize and Automations have no sidebar (Shell-Icon-Rail, 16 Dec): the island
  // takes the width from the rail.
  const sidebarAvailable = activeHomePageId === "drive" ? driveTab.open : activeHomePageId !== "dashboard" && activeHomePageId !== "customize" && activeHomePageId !== "automations";
  useBothSidesToggle({
    available: {
      sidebar: sidebarAvailable,
      panel: activeHomePageId === null && workspaceToolsAvailable && !expiredComputer && !activeAccessEnded,
    },
    workbenchCollapsed,
    toggleWorkbench,
    revealWorkbench,
  });
  // The rail's Workspaces can slide the list out over the island.
  const sidebarPeeking = sidebarPeekShown(useSidebarPeekPhase());

  return (
    <div
      ref={shellSurfaceRef}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <GitRefreshCoordinator />
      <WorkspacePrSync workspace={prSyncWorkspace} />
      <MergedArchiveCoordinator />
      {/* Always mounted: the sidebar also owns app-wide navigation keepers
          (project sync, run activity, workspace validation). Collapsing it or
          opening Settings (which shows its own section nav in its place) only
          hides it. */}
      <ShellFrame
        sidebar={<>
          <SidebarWithMachines activeFolder={activeWorkspaceFolder} hidden={settingsActive || botsActive || driveTab.open || ((sidebarCollapsed || !sidebarAvailable) && !sidebarPeeking)} />
          <BotsSidebarSlot active={botsActive} />
          {driveTab.sidebar}
        </>}
        sidebarNavActive={settingsActive}
        sidebarAvailable={sidebarAvailable}
        tabStrip={<ShellTabStrip />}
      >
        <div className="text-fg1 relative flex min-h-0 min-w-0 flex-1 overflow-hidden font-sans text-sm antialiased">
          {workspacePending && (
            <div className="flex-1" aria-label="Loading workspace" aria-busy="true" />
          )}
          {/* Every workspace uses the same conversation tree. Read-only
              history keeps its tabs/transcript and unmounts workspace tools. */}
          {renderWorkspaceShell && (
            <div
              data-cloud-workspace-surface={isCloudWorkspace(activeWorkspaceFolder) ? activeWorkspaceFolder : undefined}
              {...(isHome ? { inert: "" } : {})}
              className={[
                "absolute inset-0 flex min-h-0 min-w-0 overflow-hidden",
                isHome
                  ? "pointer-events-none invisible"
                  : "pointer-events-auto visible",
              ].join(" ")}
              aria-hidden={isHome}
            >
              <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
                {expiredComputer ? <RemoteComputerExpired name={expiredComputer} /> : activeAccessEnded ? (
                  <TeamSharingAccessEnded name={activeWorkspace?.title?.trim() || "this workspace"} />
                ) : <WorkspaceErrorBoundary
                  workspaceKey={activeWorkspace?.id ?? activeWorkspaceFolder ?? null}
                  name={activeWorkspace?.title?.trim() || "This workspace"}
                >
                  <div className="absolute inset-0 flex min-h-0 min-w-0 overflow-hidden">
                    <ConversationPane
                      workbenchCollapsed={workbenchCollapsed}
                      onToggleWorkbench={toggleWorkbench}
                      workspace={activeWorkspace}
                    />
                    {workspaceToolsAvailable && <WorkbenchPane
                      onToggleWorkbench={toggleWorkbench}
                      surfaceActive={!isHome && !workbenchCollapsed}
                      collapsed={workbenchCollapsed}
                      workspaceActive={!isHome}
                    />}
                  </div>
                </WorkspaceErrorBoundary>}
              </div>
            </div>
          )}

          {homePageIdsToRender.length > 0 && (
            <div
              {...(!isHome ? { inert: "" } : {})}
              className={[
                "absolute inset-0 flex min-h-0 min-w-0 overflow-hidden",
                isHome
                  ? "pointer-events-auto visible"
                  : "pointer-events-none invisible",
              ].join(" ")}
              aria-hidden={!isHome}
            >
              {/* Dropdowns opened inside this column stay inside it (popover-boundary.ts). */}
              <div
                {...popoverBoundaryProps}
                className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
              >
                {homePageIdsToRender.includes("dashboard") && (
                  <div
                    {...(activeHomePageId !== "dashboard" ? { inert: "" } : {})}
                    {...homeFolderDrop.handlers}
                    className={[
                      "absolute inset-0 flex min-h-0 min-w-0",
                      activeHomePageId === "dashboard"
                        ? "pointer-events-auto visible"
                        : "pointer-events-none invisible",
                      homeFolderDrop.over ? PROJECT_DROP_CLS : "",
                    ].join(" ")}
                    aria-hidden={activeHomePageId !== "dashboard"}
                  >
                    {!showWelcome && <DashboardPage />}
                  </div>
                )}
                {homePageIdsToRender.includes("customize") && (
                  <div
                    {...(activeHomePageId !== "customize" ? { inert: "" } : {})}
                    className={[
                      "absolute inset-0 flex min-h-0 min-w-0",
                      activeHomePageId === "customize"
                        ? "pointer-events-auto visible"
                        : "pointer-events-none invisible",
                    ].join(" ")}
                    aria-hidden={activeHomePageId !== "customize"}
                  >
                    <CustomizePage
                      surfaceActive={activeHomePageId === "customize"}
                    />
                  </div>
                )}
                {activeHomePageId === "drive" && (
                  <div className="absolute inset-0 flex min-h-0 min-w-0">
                    {driveTab.page}
                  </div>
                )}
                {homePageIdsToRender.includes("bots") && (
                  <div
                    {...(!botsActive ? { inert: "" } : {})}
                    className={[
                      "absolute inset-0 flex min-h-0 min-w-0",
                      botsActive
                        ? "pointer-events-auto visible"
                        : "pointer-events-none invisible",
                    ].join(" ")}
                    aria-hidden={!botsActive}
                  >
                    <BotsPage active={botsActive} />
                  </div>
                )}
                {homePageIdsToRender.includes("automations") && (
                  <div
                    {...(activeHomePageId !== "automations" ? { inert: "" } : {})}
                    className={[
                      "absolute inset-0 flex min-h-0 min-w-0",
                      activeHomePageId === "automations"
                        ? "pointer-events-auto visible"
                        : "pointer-events-none invisible",
                    ].join(" ")}
                    aria-hidden={activeHomePageId !== "automations"}
                  >
                    <AutomationsPage active={activeHomePageId === "automations"} />
                  </div>
                )}
                {homePageIdsToRender.includes("settings") && (
                  <div
                    {...(activeHomePageId !== "settings" ? { inert: "" } : {})}
                    data-zeros-root=""
                    className={[
                      "zeros-settings-root absolute inset-0 flex min-h-0 min-w-0",
                      activeHomePageId === "settings"
                        ? "pointer-events-auto visible"
                        : "pointer-events-none invisible",
                    ].join(" ")}
                    aria-hidden={activeHomePageId !== "settings"}
                  >
                    <SettingsPage />
                  </div>
                )}
                {homePageIdsToRender.includes("repo") && repoProjectForDeck && (
                  <div
                    {...(activeHomePageId !== "repo" ? { inert: "" } : {})}
                    className={[
                      "absolute inset-0 flex min-h-0 min-w-0",
                      activeHomePageId === "repo"
                        ? "pointer-events-auto visible"
                        : "pointer-events-none invisible",
                    ].join(" ")}
                    aria-hidden={activeHomePageId !== "repo"}
                  >
                    <RepoPage project={repoProjectForDeck} />
                  </div>
                )}
                {homePageIdsToRender.includes("create") && (
                  <div
                    {...(activeHomePageId !== "create" ? { inert: "" } : {})}
                    className={[
                      "absolute inset-0 flex min-h-0 min-w-0",
                      activeHomePageId === "create"
                        ? "pointer-events-auto visible"
                        : "pointer-events-none invisible",
                    ].join(" ")}
                    aria-hidden={activeHomePageId !== "create"}
                  >
                    {activeHomePageId === "create" && (
                      <DispatcherPage
                        active
                        initialProjectId={createWorkspaceProjectId}
                        onOpenProject={openProject}
                        onOpenGithubProject={openGithubProject}
                        onQuickStart={quickStart}
                      />
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </ShellFrame>
    </div>
  );
}

const openFromSidebar = (key: string) => { void openRemoteWorkspace(key); };
/** Its own component, so a computer's list never renders the shell again. */
function SidebarWithMachines({ hidden, activeFolder }: { hidden: boolean; activeFolder: string | null | undefined }) {
  return <AppSidebar hidden={hidden} remote={useMachineWorkspaceList(activeFolder ?? undefined, openFromSidebar)} />;
}

/** Everything below the auth/appearance gate: the native bridge and the app.
 *  <AppShell> owns the providers and AuthGate above this boundary. */
export function AppShellBody() {
  useEditHistoryMenu();
  return (
    // App-wide: every shell surface, including Settings, uses Tooltip.
    <TooltipProvider>
      <BridgeProvider>
        <AgentSessionsProvider>
          <HydrateAiApiKey />
          <AnalyticsBoot />
          <PreWarmAgents />
          <ReloadOnProjectChange />
          <ChatsPersistence />
          <LocalLinkNavigation readChat={rowToThread} />
          <CloudWorkspaceLifecycle />
          <ChatUnreadTracking />
          <CommandRuns />
          <ChatTitleBackfill />
          <LimitResumeController />
          <McpSignInNotifications />
          <BrowserConfirmationController />
          <AgentControlConfirmationController />
          <ComputerUseController />
          <SimulatorController />
          <ShellRouter />
        </AgentSessionsProvider>
      </BridgeProvider>
    </TooltipProvider>
  );
}

/** Above the AuthGate so a zeros://invite deep link is captured even when
 *  signed out or cold-launching, and the pending token is dropped on sign-out
 *  so it cannot bleed into the next account. Navigation
 *  to Settings is set via the store + persisted section key; harmless while
 *  signed out, and the post-sign-in mount opens the invite over General. */
function InviteDeepLinkHandler() {
  const dispatch = useWorkspaceDispatch();
  const { status, userId } = useAuth();
  const openTeamForInvite = React.useCallback(() => {
    setSetting("settings:active-section", "user:general");
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  }, [dispatch]);
  useInviteDeepLink(openTeamForInvite);
  const prevUserId = React.useRef(userId);
  React.useEffect(() => {
    const signedOut = prevUserId.current !== null && userId === null && status === "unauthenticated";
    const accountChanged =
      prevUserId.current !== null &&
      userId !== null &&
      prevUserId.current !== userId;
    if (signedOut || accountChanged) {
      clearPendingInviteToken();
      // Account presentation retires before AuthProvider publishes identity.
    }
    prevUserId.current = userId;
  }, [status, userId]);
  return null;
}

/** WorkOS/organization events invalidate the shared exact `/v1/me` snapshot;
 * the store retains its last confirmed value while the refresh is in flight. */
function AuthSecurityEventHandler() {
  const { status } = useAuth();
  const dispatch = useWorkspaceDispatch();
  React.useEffect(() => {
    const off = nativeListen<{ accountId: string; sessionId: string }>("open-account-sessions", binding => {
      const stored = getStoredAuthUser(), key = accountSessionKey(stored);
      if (!key || stored?.accountId !== binding.accountId || stored.sessionId !== binding.sessionId) return;
      requestAccountSessions(key);
      requestUserSettingsSection("account");
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
    });
    return () => { void off.then(stop => stop()); };
  }, [dispatch]);
  React.useEffect(() => {
    if (status !== "authenticated") return;
    let active = true;
    let off: (() => void) | undefined;
    void nativeListen("auth-security-event", () => {
      if (!active) return;
      void refreshTeams().finally(() => requestTeamResync());
    }).then((unsubscribe) => {
      if (active) off = unsubscribe;
      else unsubscribe();
    });
    return () => {
      active = false;
      off?.();
    };
  }, [status]);
  return null;
}

function ArchivedSyncCleanupNotifications() {
  const { status, userId } = useAuth();
  const dismissed = useRef(new Set<string>());
  useEffect(() => {
    if (status !== "authenticated" || !userId) return;
    let active = true;
    const visible = new Set<string>();
    const stop = watchArchivedSyncCleanups(cleanups => {
      const pendingIds = new Set(cleanups.map(({ workspaceId }) => `archived-sync-${userId}-${workspaceId}`));
      for (const id of visible) if (!pendingIds.has(id)) {
        toast.dismiss(id);
        visible.delete(id);
        dismissed.current.delete(id);
      }
      for (const { workspaceId, folder, workspaceName } of cleanups) {
        const id = `archived-sync-${userId}-${workspaceId}`;
        if (visible.has(id) || dismissed.current.has(id)) continue;
        visible.add(id);
        const workspace = cloudWorkspaceDocumentById(workspaceId);
        const name = workspace ? cloudWorkspaceDocumentTitle(workspace) : workspaceName ?? folder.split("/").at(-1);
        let choosing = false;
        const choose = async (remove: boolean) => {
          if (choosing || !active || !visible.has(id)) return;
          choosing = true;
          try {
            if (remove) {
              const result = await removeArchivedSyncFiles(workspaceId);
              if (!result) throw new Error("Cleanup is unavailable.");
              if (result.failed) {
                if (active) toast.error(archivedSyncCleanupMessage(result));
                return;
              }
              if (active) toast.success(archivedSyncCleanupMessage(result));
            } else if (!await keepArchivedSyncFiles(workspaceId)) {
              throw new Error("Cleanup is unavailable.");
            }
            if (active) toast.dismiss(id);
          } catch {
            if (active && visible.has(id)) toast.error(remove ? "Couldn't remove synced files" : "Couldn't save your choice");
          } finally { choosing = false; }
        };
        toast(`${name} was archived`, {
          id, duration: Infinity, description: folder,
          onDismiss: () => { if (active && visible.has(id)) dismissed.current.add(id); },
          actions: <>
            <Button onClick={() => void choose(false)}>Keep files</Button>
            <Button variant="destructive-secondary" onClick={() => void choose(true)}>Remove synced files</Button>
          </>,
        });
      }
    });
    return () => { active = false; stop(); for (const id of visible) toast.dismiss(id); };
  }, [status, userId]);
  return null;
}

export function AppShell() {
  useEffect(() => {
    const unlisten = nativeListen("image-save-failed", () => toast.error("Couldn’t save image"));
    const unlistenSaved = listenForMediaSaves();
    return () => { void unlisten.then((off) => off()); void unlistenSaved.then((off) => off()); };
  }, []);
  return (
    <AppearanceProvider>
      <AuthProvider onStoredIdentity={installAccountPresentationIdentity}>
        {/* The single app-wide toast surface: never add inline pills or banners for
            transient feedback. Above the AuthGate
            so toasts, including auto-update, render on the login screen. */}
        <Toaster />
        {/* Team sharing 3B: one Reassign dialog, opened from a row, the details or a no-Creator refusal. */}
        <ReassignDialogHost />
        <LinkFilesDialogHost />
        <ForkToWorkspaceDialogHost />
        <GithubAppNotifications />
        {/* Above the gate so a main-process-staged update can notify on the
            login screen too. Main owns checking/downloading even with no
            renderer; useAnyAgentRunning reads a global Zustand store, so no
            provider below the gate is required. */}
        <UpdateNotifications />
        <RemoteWorkspacesSync />
        <RemoteAttention />
        <KeepAwakeController />
        <QuitConfirmController />
        <InviteDeepLinkHandler />
        <AuthSecurityEventHandler />
        <ArchivedSyncCleanupNotifications />
        <AuthGate>
          <DataGate>
            <AppShellBody />
            <LocalCommandApprovalHost />
            <CloudHandoutHost />
            <NotifyUserHost />
          </DataGate>
        </AuthGate>
      </AuthProvider>
    </AppearanceProvider>
  );
}

export default AppShell;
