import { cloudPrCheckAnnotations, cloudPrCheckLog, cloudPrDiscover, cloudPrReviewDiff, cloudPrStatus, cloudSourceRead, ghCloud } from "./cloud-github";
// ──────────────────────────────────────────────────────────
// Capability-grouped command registration
// ──────────────────────────────────────────────────────────
//
// Each capability group calls `setCommand(...)` for the commands it owns. The
// router's initial table registers every
// command as `notImpl`; this file replaces entries with real handlers
// as they come online. Keeps the "what's ready vs stubbed" question
// one-file-away from any caller.
// ──────────────────────────────────────────────────────────

import { setCommand } from "../router";
import { editHistory } from "./edit-history";
import {
  remoteHostsAnswer, remoteHostsConnect, remoteHostsConsentAnswer, remoteHostsLocalDevices, remoteHostsDisconnect, remoteHostsFeature, remoteHostsFiles, remoteHostsForget, remoteHostsHandout, remoteHostsHistory, remoteHostsList, remoteHostsMacAccess, remoteHostsMacLeave, remoteHostsOpenWorkspace, remoteHostsPage, remoteHostsOperate, remoteHostsPair, remoteHostsPairAbandon, remoteHostsPairAnswer, remoteHostsPairCancel, remoteHostsPairRecover, remoteHostsPairings, remoteHostsPending, remoteHostsPrompts, remoteHostsRead, remoteHostsRemoveMachine, remoteHostsGithub, remoteHostsSshIdentity, remoteHostsSshScan,
  remoteHostsResync, remoteHostsUncertain, remoteHostsUncertainDismiss, remoteHostsUncertainRetry, remoteHostsUncertainStatus, remoteHostsWatch,
} from "./remote-hosts";
import { cursorSubscription } from "./cursor-subscription";
import { providerSubscription } from "./provider-subscription";
import { openCodeProviderKeys } from "./opencode-provider-keys";
import { antigravitySettings } from "./antigravity";
import { cloudProviderAuth, cloudProviderImportMacKey } from "./cloud-provider-auth";
import { cloudEnvironmentLocal } from "./cloud-environment-local";
import {
  nativeAppIcons,
  nativeAppNames,
  toolArtworkImages,
} from "./computer-use";
import {
  dialogPickFolder,
  engineResetToDefault,
  engineDataProblem,
  getEnginePort,
  getEngineToken,
  getEngineRoot,
  openProjectFolder,
  openProjectFolderPath,
  pickProjectFolder,
} from "./sidecar";
import {
  openAgentConfig,
  openInstallTerminal,
  openInTerminal,
  openItemDefault,
  resolveOpenItem,
  revealInFinder,
  openMediaDefault,
  shellOpenUrl,
} from "./shell";
import { chooseOpenApp, detectOpenApps, openInApp, removeOpenApp, undoRemoveOpenApp } from "./open-apps";
import { listCodeFonts } from "./code-fonts";
import {
  keychainDelete,
  keychainGet,
  keychainHas,
  keychainSet,
} from "./secrets";
import {
  authClearSession,
  authGetAccessToken,
  authGetSessionUser,
  authSignOutEverywhere,
  authListAccounts,
  authSwitchAccount,
} from "./auth-session";
import { authCancelSignIn, authStartSignIn } from "./workos-auth";
import { agentContextFiles } from "./agent-context";
import { agentMemoryFiles } from "./agent-memory";
import { pickCssFile, readCssFile, writeCssFile } from "./css-files";
import { readFile, readFileRange, readImageThumbnail, writeFile } from "./files";
import { openArtifact, closeArtifact } from "../../artifact-protocol";
import { openFileMediaSource, closeFileMediaSource, replyFileMediaRange, downloadFileMediaSource } from "../../file-media-protocol";
import { skillsList } from "./skills";
import { agentCommandsList } from "./agent-commands";
import { discoverLocalhostServices } from "./localhost";
import { notifySend } from "./notifications";
import {
  processDiagnosticsReport,
  processMetricsSnapshot,
  rendererMemoryReport,
} from "./process-metrics";
import { agentAttachmentWrite } from "./agent-attachments";
import { registerAttachmentSourceIpc } from "../attachment-source";
import { registerProjectFolderIpc } from "../project-folders";
import { terminalHistory } from "./terminal-history";
import { designExportPng } from "./design-export";
import { designCaptureAcquire, designCaptureRelease } from "../../design-capture-admission";
import {
  processRelaunch,
  systemIdleTime,
  updaterCheck,
  updaterInstall,
  updaterStatus,
  updaterRequire,
} from "../../updater";
// Single-writer migration: the DB-touching git/workspace IPC handlers were
// MOVED onto the engine bridge (apps/desktop/src/renderer/platform/git.ts now routes them through the
// RuntimeClient → workspace/service.ts handle()), so they're no longer
// registered here — Electron main can no longer open zeros.db. Only the
// DB-FREE handlers remain (file listing by cwd + repo init/clone/inspect on the
// host filesystem). The invariant this protects: exactly ONE process ever
// writes zeros.db, so two writers can never race on the same SQLite file.
import {
  gitListFiles,
  workspaceClone,
  workspaceCloneList,
  workspaceCloneForget,
  workspaceCloneCancel,
  workspaceInitRepo,
  workspaceInspectFolder,
} from "./git";
// GitHub PR ops moved onto the engine bridge (single-writer). Only the AUTH ops
// (safeStorage-only, never the DB) + the token courier stay in Electron main.
import {
  ghAgentCredentialsUseOwn,
  ghSettingsReset,
  ghAppCancel,
  ghAppConnect,
  ghAuthSnapshot,
  ghCredentialClear,
  ghMethodDisconnect,
  ghMethodSelect,
  ghPatConnect,
  ghPatRestore,
  withNativeErrors,
} from "./github";
import { shortcutsGet, shortcutsOpenSettings, shortcutsRecord, shortcutsSave } from "./shortcuts";
// Detach-mode IPC removed (dead — zero renderer callers; its detach_state access
// was the last DB-touching path in main). Engine impl stays for a future re-wire.
import {
  appearanceSetMode,
  appZoomSet,
  windowDragEnd,
  windowDragStart,
  windowSetBackground,
  windowZoomToggle,
  windowClose,
} from "./window";
import { appInfo, appSettingGet, appSettingSet, engineRestart, localNavigationReady } from "./app";
import { logSubmit, logsExportOpen, logsRecent } from "./logs";
import { cloudCatalogStreamStateCommand, cloudWorkspaceCapability } from "./cloud-capability";
import { accountStreamFollowCommand, accountStreamStateCommand, accountStreamBehindCommand, accountStreamLiveCommand } from "../../cloud-account-stream/install";
import { cloudChatCache } from "./cloud-chat-cache";
import { fullDiskAccessOpenSettings, fullDiskAccessStatus } from "./full-disk-access";
import {
  localStorageCancel,
  localStorageClearCache,
  localStorageMeasure,
  localStorageReveal,
} from "./local-storage";
export function registerAllCommands(): void {
  registerAttachmentSourceIpc();
  registerProjectFolderIpc();
  // App info (runtime mode / version / platform) — consumed by the
  // renderer analytics layer to route events to the right PostHog
  // project (Zeros Dev vs Zeros). Metadata only.
  setCommand("app_info", appInfo);
  setCommand("edit_history", editHistory);
  setCommand("full_disk_access_status", fullDiskAccessStatus);
  setCommand("full_disk_access_open_settings", fullDiskAccessOpenSettings);
  setCommand("local_storage_measure", localStorageMeasure);
  setCommand("terminal_history", terminalHistory);
  setCommand("local_storage_cancel", localStorageCancel);
  setCommand("local_storage_clear_cache", localStorageClearCache);
  setCommand("local_storage_reveal", localStorageReveal);
  setCommand("local_navigation_ready", localNavigationReady);
  setCommand("cursor_subscription", cursorSubscription);
  setCommand("provider_subscription", providerSubscription);
  setCommand("antigravity_settings", antigravitySettings);
  setCommand("cloud_provider_auth", cloudProviderAuth);
  setCommand("cloud_provider_import_mac_key", cloudProviderImportMacKey);
  setCommand("cloud_environment_local", cloudEnvironmentLocal);

  // App settings (plain-JSON, main-process readable) + in-place engine
  // restart. These settings persist to <userData>/app-settings.json so
  // spawnEngine can read them before launching the engine child; engine_restart
  // respawns the engine so startup-only runtime settings apply without a full
  // app relaunch.
  // Structured app logs — renderer console forwarding + the feedback form's
  // scrubbed log tail ("Include recent app logs" / View). See commands/logs.ts.
  setCommand("log_submit", logSubmit);
  setCommand("logs_recent", logsRecent);
  setCommand("logs_export_open", logsExportOpen);

  setCommand("app_setting_get", appSettingGet);
  setCommand("app_setting_set", appSettingSet);
  setCommand("engine_restart", engineRestart);

  // Sidecar and project folder
  setCommand("get_engine_port", getEnginePort);
  setCommand("engine_data_problem", engineDataProblem);
  setCommand("get_engine_token", getEngineToken);
  setCommand("get_engine_root", getEngineRoot);
  setCommand("open_project_folder", openProjectFolder);
  setCommand("open_project_folder_path", openProjectFolderPath);
  setCommand("pick_project_folder", pickProjectFolder);
  setCommand("engine_reset_to_default", engineResetToDefault);

  // Shell helpers
  setCommand("shell_open_url", shellOpenUrl);
  setCommand("resolve_open_item", resolveOpenItem);
  setCommand("reveal_in_finder", revealInFinder);
  setCommand("open_item_default", openItemDefault);
  setCommand("open_in_terminal", openInTerminal);
  setCommand("open_agent_config", openAgentConfig);
  setCommand("open_install_terminal", openInstallTerminal);
  setCommand("list_code_fonts", ({ selected }) => listCodeFonts(selected));
  // Topbar "Open in…" — installed-IDE probe (+ real app icons) and the
  // open-a-worktree-in-a-detected-IDE launcher. See commands/open-apps.ts.
  setCommand("detect_open_apps", detectOpenApps);
  setCommand("choose_open_app", chooseOpenApp);
  setCommand("remove_open_app", removeOpenApp);
  setCommand("undo_remove_open_app", undoRemoveOpenApp);
  setCommand("native_app_icons", nativeAppIcons);
  setCommand("native_app_names", nativeAppNames);
  setCommand("tool_artwork_images", toolArtworkImages);
  setCommand("open_in_app", openInApp);

  setCommand("cloud_workspace_capability", cloudWorkspaceCapability);
  setCommand("cloud_catalog_stream_state", cloudCatalogStreamStateCommand);
  setCommand("cloud_account_stream_follow", (args, event) => accountStreamFollowCommand(args, event.sender));
  setCommand("cloud_account_stream_state", () => accountStreamStateCommand());
  setCommand("cloud_account_stream_behind", args => accountStreamBehindCommand(args));
  setCommand("cloud_account_stream_live", () => accountStreamLiveCommand());
  setCommand("cloud_chat_cache", cloudChatCache);

  // Auth: main owns the WorkOS token pair (auth-session.ts); the renderer only
  // ever gets a live access token or identity claims, NEVER the refresh token.
  // Main installs sessions after its own PKCE exchange; there is deliberately NO
  // renderer "install session" command, so a renderer XSS can't plant tokens.
  setCommand("auth_get_access_token", authGetAccessToken);
  setCommand("auth_get_session_user", authGetSessionUser);
  setCommand("auth_clear_session", authClearSession);
  setCommand("auth_sign_out_everywhere", authSignOutEverywhere);
  setCommand("auth_list_accounts", authListAccounts);
  setCommand("auth_switch_account", authSwitchAccount);
  // Start/cancel the hosted WorkOS sign-in; Electron main owns PKCE.
  setCommand("auth_start_signin", authStartSignIn);
  setCommand("auth_cancel_signin", authCancelSignIn);

  // Keychain, CSS, skills, and localhost
  setCommand("opencode_provider_keys", openCodeProviderKeys);
  setCommand("keychain_set", keychainSet);
  setCommand("keychain_get", keychainGet);
  setCommand("keychain_has", keychainHas);
  setCommand("keychain_delete", keychainDelete);
  setCommand("agent_context_files", agentContextFiles);
  setCommand("agent_memory_files", agentMemoryFiles);
  setCommand("pick_css_file", pickCssFile);
  setCommand("read_css_file", readCssFile);
  setCommand("write_css_file", writeCssFile);
  setCommand("read_file", readFile);
  setCommand("read_file_range", readFileRange);
  setCommand("file_media_open", openFileMediaSource);
  setCommand("file_media_close", closeFileMediaSource);
  setCommand("file_media_reply", replyFileMediaRange);
  setCommand("file_media_download", downloadFileMediaSource);
  setCommand("artifact_open", openArtifact);
  setCommand("artifact_close", closeArtifact);
  setCommand("open_media_default", openMediaDefault);
  setCommand("read_image_thumbnail", readImageThumbnail);
  setCommand("write_file", writeFile);
  setCommand("skills_list", skillsList);
  setCommand("agent_commands_list", agentCommandsList);
  setCommand("discover_localhost_services", discoverLocalhostServices);

  // Notifications, updater, and process
  setCommand("notify_send", notifySend);
  setCommand("process_metrics_snapshot", processMetricsSnapshot);
  setCommand("process_diagnostics_report", processDiagnosticsReport);
  setCommand("renderer_memory_report", rendererMemoryReport);
  setCommand("updater_check", updaterCheck);
  setCommand("updater_install", updaterInstall);
  setCommand("updater_status", updaterStatus);
  setCommand("updater_require", updaterRequire);

  // Remote workspaces (internal feature, enforced in main)
  setCommand("remote_hosts_feature", remoteHostsFeature);
  setCommand("remote_hosts_list", remoteHostsList);
  setCommand("remote_hosts_mac_access", remoteHostsMacAccess);
  setCommand("remote_hosts_mac_leave", remoteHostsMacLeave);
  setCommand("remote_hosts_connect", remoteHostsConnect);
  setCommand("remote_hosts_disconnect", remoteHostsDisconnect);
  setCommand("remote_hosts_watch", remoteHostsWatch);
  setCommand("remote_hosts_operate", remoteHostsOperate);
  setCommand("remote_hosts_read", remoteHostsRead);
  setCommand("remote_hosts_open_workspace", remoteHostsOpenWorkspace);
  setCommand("remote_hosts_page", remoteHostsPage);
  setCommand("remote_hosts_prompts", remoteHostsPrompts);
  setCommand("remote_hosts_files", remoteHostsFiles);
  setCommand("remote_hosts_handout", remoteHostsHandout);
  setCommand("remote_hosts_history", remoteHostsHistory);
  setCommand("remote_hosts_answer", remoteHostsAnswer);
  setCommand("remote_hosts_pending", remoteHostsPending);
  setCommand("remote_hosts_ssh_identity", remoteHostsSshIdentity);
  setCommand("remote_hosts_ssh_scan", remoteHostsSshScan);
  setCommand("remote_hosts_pair", remoteHostsPair);
  setCommand("remote_hosts_local_devices", remoteHostsLocalDevices);
  setCommand("remote_hosts_consent_answer", remoteHostsConsentAnswer);
  setCommand("remote_hosts_pair_answer", remoteHostsPairAnswer);
  setCommand("remote_hosts_pair_cancel", remoteHostsPairCancel);
  setCommand("remote_hosts_pairings", remoteHostsPairings);
  setCommand("remote_hosts_pair_recover", remoteHostsPairRecover);
  setCommand("remote_hosts_pair_abandon", remoteHostsPairAbandon);
  setCommand("remote_hosts_forget", remoteHostsForget);
  setCommand("remote_hosts_remove_machine", remoteHostsRemoveMachine);
  setCommand("remote_hosts_github", remoteHostsGithub);
  setCommand("remote_hosts_resync", remoteHostsResync);
  setCommand("remote_hosts_uncertain", remoteHostsUncertain);
  setCommand("remote_hosts_uncertain_status", remoteHostsUncertainStatus);
  setCommand("remote_hosts_uncertain_retry", remoteHostsUncertainRetry);
  setCommand("remote_hosts_uncertain_dismiss", remoteHostsUncertainDismiss);
  setCommand("process_relaunch", processRelaunch);
  setCommand("system_idle_time", systemIdleTime);

  // Agent transcript and chat-list persistence moved to the engine's
  // unified Zeros DB (reached over the bridge); the retired electron/db.ts handlers are
  // gone. Image attachments stay here — a file-write, unrelated to chat storage.
  //
  // Native startup fallback for the engine bridge's attachment writer. Normal
  // sends use attachment.write so desktop and relay clients share one protocol.
  setCommand("agent_attachment_write", agentAttachmentWrite);
  setCommand("design_export_png", designExportPng);
  setCommand("design_capture_acquire", designCaptureAcquire);
  setCommand("design_capture_release", designCaptureRelease);

  // Git + GitHub integration workspace lifecycle. Engine logic lives in
  // apps/desktop/src/engine/git/; these handlers
  // are thin pass-throughs.
  // workspace lifecycle (create/list/get/archive/restore/delete) moved to the
  // engine bridge (single-writer) — they all resolve a workspace from zeros.db.

  // ── UI-WIRING STATUS (audit 2026-05-31, scope: write-UI deferred) ──
  // The git/PR commands below are fully implemented + IPC-registered, but
  // most have NO renderer UI yet — they're "engine-only / pending UI". The
  // Changes/Diff write tab that would call them is a separate, later effort
  // (deliberately deferred). Don't read "registered" as "reachable from the
  // app". Currently renderer-wired: git_rename_branch (topbar rename),
  // gh_pr_list (composer #-PR picker), gh_auth_*, the workspace_* lifecycle
  // + propose_branch_name + create_from_branch, and detach_*. Engine-only
  // until the write-UI lands: git_status/list_files/diff/log/list_branches,
  // git_checkout/create_branch_from/stage/unstage/commit/push/pull/rebase/
  // stash_save/stash_pop/fetch/change_target_branch, and gh_pr_create/update/
  // mark_ready/get/merge (~22 commands).
  //
  // Git operations. Read paths
  // (status / diff / log / list-branches) use isomorphic-git; write
  // paths (commit / push / pull / rebase / stash / fetch / stage /
  // checkout / rename) shell out to system git.
  // Single-writer: all DB-touching git ops now run on the engine over the bridge
  // (apps/desktop/src/renderer/platform/git.ts → workspace/service.ts handle()). The only git handler
  // that stays in main is git_list_files — DB-FREE (lists files in a cwd via
  // `git ls-files`, no workspace lookup).
  setCommand("git_list_files", gitListFiles);

  // GitHub auth is method-addressed and main-owned. Every response is
  // secret-free; selected credentials reach the engine over private stdin.
  // withNativeErrors keeps each failure's code + remediation intact across IPC,
  // which Electron would otherwise flatten into one prefixed string.
  setCommand("gh_auth_snapshot", withNativeErrors(ghAuthSnapshot));
  setCommand("gh_app_cancel", ghAppCancel);
  setCommand("gh_cloud", ghCloud);
  setCommand("cloud_pr_status", cloudPrStatus);
  setCommand("cloud_pr_discover", cloudPrDiscover);
  setCommand("cloud_pr_review_diff", cloudPrReviewDiff);
  setCommand("cloud_pr_check_annotations", cloudPrCheckAnnotations);
  setCommand("cloud_pr_check_log", cloudPrCheckLog);
  setCommand("cloud_source_read", cloudSourceRead);
  setCommand("gh_app_connect", withNativeErrors(ghAppConnect));
  setCommand("gh_method_select", withNativeErrors(ghMethodSelect));
  setCommand("gh_pat_connect", withNativeErrors(ghPatConnect));
  setCommand("gh_pat_restore", withNativeErrors(ghPatRestore));
  setCommand("gh_method_disconnect", withNativeErrors(ghMethodDisconnect));
  setCommand("gh_credential_clear", withNativeErrors(ghCredentialClear));
  setCommand("gh_agent_credentials_use_own", withNativeErrors(ghAgentCredentialsUseOwn));
  setCommand("gh_settings_reset", withNativeErrors(ghSettingsReset));
  // GitHub PR ops (create/update/markReady/get/list/merge/checks/commits/
  // reviews/comment), cross-tool interop (git_list_all_branches,
  // workspace_create_from_branch), the background-rename hook
  // (workspace_propose_branch_name), and detach mode all moved off Electron main
  // (single-writer). PR ops run on the engine bridge with the token couriered
  // there; detach is dead code (removed).

  // Repository setup dialogs:
  // workspace_init_repo — fresh git repo via Quick Start dialog.
  // workspace_clone     — clone a remote URL via Open GitHub project.
  // Both produce a repoRoot; the renderer then registers it as a
  // project + (optionally) calls workspace_create for the first
  // worktree.
  setCommand("workspace_init_repo", workspaceInitRepo);
  setCommand("workspace_clone", workspaceClone);
  setCommand("workspace_clone_list", workspaceCloneList);
  setCommand("workspace_clone_forget", workspaceCloneForget);
  setCommand("workspace_clone_cancel", workspaceCloneCancel);
  setCommand("workspace_inspect_folder", workspaceInspectFolder);
  setCommand("dialog_pick_folder", dialogPickFolder);

  // Interactive PTY sessions are ENGINE-owned
  // (apps/desktop/src/engine/pty/) and reached over the shared bridge, so the
  // legacy Electron-IPC pty_* handlers were retired. See renderer/platform/pty.ts.

  // Custom window chrome — drag + zoom via JS instead of CSS drag
  // region, so column headers can keep firing click events for popover
  // dismissal. See apps/desktop/electron/ipc/commands/window.ts.
  setCommand("window_drag_start", windowDragStart);
  setCommand("window_drag_end", windowDragEnd);
  setCommand("window_zoom_toggle", windowZoomToggle);
  setCommand("window_close", windowClose);
  // Theme-aware native window background (see window.ts) — the
  // renderer reports the resolved --bg1 after each theme change.
  setCommand("window_set_background", windowSetBackground);
  // Durable appearance mode + nativeTheme sync (see window.ts) — the
  // renderer reports the theme MODE after each apply; main persists it
  // to userData (purge-proof) and points native chrome at the app theme.
  setCommand("appearance_set_mode", appearanceSetMode);
  // Settings › Appearance › Zoom, kept in userData for the next launch.
  setCommand("app_zoom_set", appZoomSet);
  // The shortcuts the person changed; main owns them for the menu.
  setCommand("shortcuts_get", shortcutsGet);
  setCommand("shortcuts_save", shortcutsSave);
  setCommand("shortcuts_record", shortcutsRecord);
  setCommand("shortcuts_open_settings", shortcutsOpenSettings);
}
