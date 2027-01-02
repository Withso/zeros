// ──────────────────────────────────────────────────────────
// Zeros Electron — IPC router
// ──────────────────────────────────────────────────────────
//
// The renderer calls `window.__ZEROS_NATIVE__.invoke("cmd_name", args)`,
// which the preload forwards to `ipcMain.handle("zeros:invoke", ...)`.
// This router dispatches the command name to the matching handler.
//
// `commandTable` below is the single source of truth for what the renderer may
// ask the main process to do: one entry per command name, and an UNKNOWN name
// throws rather than resolving `undefined` — a silent undefined is
// indistinguishable from "the handler returned nothing", which is exactly how
// a typo'd command name hides for days.
//
// Entries start life as `notImpl(...)` placeholders and are replaced in-place
// by `registerCommand` as each handler is wired, so the table doubles as an
// at-a-glance inventory of the entire native surface.
// ──────────────────────────────────────────────────────────

import { IS_LOCAL_DEVELOPMENT } from "../runtime-mode";
import { ipcMain, type IpcMainInvokeEvent } from "electron";

export const IPC_INVOKE_CHANNEL = "zeros:invoke";

/** Handler signature — receives parsed args object, returns a value
 *  (or promise) that the renderer awaits. Throw to propagate an error
 *  back to the renderer's awaited `invoke()`. */
export type CommandHandler = (
  args: Record<string, unknown>,
  event: IpcMainInvokeEvent,
) => unknown | Promise<unknown>;

/** Placeholder entry: throws a clear "not wired" error back to the renderer
 *  instead of resolving `undefined`, so an un-implemented command fails loudly
 *  at the call site. The second argument is a bookkeeping ordinal kept beside
 *  each table entry; it is never shown to the user. */
function notImpl(cmd: string, _order: number): CommandHandler {
  return () => {
    throw new Error(
      `[Zeros] IPC command "${cmd}" is not available in this build.`,
    );
  };
}

/** The full command table. Keep this list in sync — a missing entry
 *  means a React call site throws "unknown command" in Electron.
 */
const commandTable: Record<string, CommandHandler> = {
  // ── App info (runtime mode / version) — for analytics routing ──
  app_info: notImpl("app_info", 1),
  edit_history: notImpl("edit_history", 0),
  full_disk_access_status: notImpl("full_disk_access_status", 1),
  full_disk_access_open_settings: notImpl("full_disk_access_open_settings", 1),
  local_storage_measure: notImpl("local_storage_measure", 1),
  terminal_history: notImpl("terminal_history", 1),
  local_storage_cancel: notImpl("local_storage_cancel", 1),
  local_storage_clear_cache: notImpl("local_storage_clear_cache", 1),
  local_storage_reveal: notImpl("local_storage_reveal", 1),
  local_navigation_ready: notImpl("local_navigation_ready", 1),
  cursor_subscription: notImpl("cursor_subscription", 1),
  provider_subscription: notImpl("provider_subscription", 1),
  antigravity_settings: notImpl("antigravity_settings", 1),
  cloud_provider_auth: notImpl("cloud_provider_auth", 1),
  cloud_provider_import_mac_key: notImpl("cloud_provider_import_mac_key", 1),
  cloud_environment_local: notImpl("cloud_environment_local", 1),

  // ── App settings (plain-JSON, main-readable) + engine restart ──
  app_setting_get: notImpl("app_setting_get", 1),
  app_setting_set: notImpl("app_setting_set", 1),
  engine_restart: notImpl("engine_restart", 1),
  keep_awake_get: notImpl("keep_awake_get", 1),
  keep_awake_set: notImpl("keep_awake_set", 1),
  keep_awake_activity: notImpl("keep_awake_activity", 1),
  local_commands_approvals: notImpl("local_commands_approvals", 1),
  local_commands_elsewhere: notImpl("local_commands_elsewhere", 1),
  local_commands_decide: notImpl("local_commands_decide", 1),
  local_commands_notify: notImpl("local_commands_notify", 1),
  local_commands_always_get: notImpl("local_commands_always_get", 1),
  local_commands_always_set: notImpl("local_commands_always_set", 1),
  local_commands_device: notImpl("local_commands_device", 1),
  local_commands_connect: notImpl("local_commands_connect", 1),
  local_commands_disconnect: notImpl("local_commands_disconnect", 1),
  device_pairing_issue: notImpl("device_pairing_issue", 1),
  device_pairing_read: notImpl("device_pairing_read", 1),
  device_pairing_confirm: notImpl("device_pairing_confirm", 1),
  device_pairing_cancel: notImpl("device_pairing_cancel", 1),
  notify_user_attention: notImpl("notify_user_attention", 1),
  notify_user_agent: notImpl("notify_user_agent", 1),
  notify_user_enabled: notImpl("notify_user_enabled", 1),
  notify_user_permission: notImpl("notify_user_permission", 1),
  notify_user_open_settings: notImpl("notify_user_open_settings", 1),
  notify_user_ask: notImpl("notify_user_ask", 1),
  notify_user_view: notImpl("notify_user_view", 1),
  notify_user_badge: notImpl("notify_user_badge", 1),
  notify_user_take_open: notImpl("notify_user_take_open", 1),
  notify_user_take_toasts: notImpl("notify_user_take_toasts", 1),
  workspace_sync_statuses: notImpl("workspace_sync_statuses", 1),
  workspace_sync_archived_cleanups: notImpl("workspace_sync_archived_cleanups", 1),
  workspace_sync_remove_archived_files: notImpl("workspace_sync_remove_archived_files", 1),
  workspace_sync_keep_archived_files: notImpl("workspace_sync_keep_archived_files", 1),
  workspace_sync_choose: notImpl("workspace_sync_choose", 1),
  workspace_sync_stop: notImpl("workspace_sync_stop", 1),
  cloud_terminal_open: notImpl("cloud_terminal_open", 1),
  cloud_terminal_send: notImpl("cloud_terminal_send", 1),
  cloud_terminal_detach: notImpl("cloud_terminal_detach", 1),
  cloud_terminal_views: notImpl("cloud_terminal_views", 1),
  cloud_read_dial: notImpl("cloud_read_dial", 1),
  cloud_design_dial: notImpl("cloud_design_dial", 1),
  cloud_design_request: notImpl("cloud_design_request", 1),
  cloud_design_engine_request: notImpl("cloud_design_engine_request", 1),
  cloud_design_cancel: notImpl("cloud_design_cancel", 1),
  cloud_read_request: notImpl("cloud_read_request", 1),
  cloud_read_cancel: notImpl("cloud_read_cancel", 1),
  cloud_read_relayed: notImpl("cloud_read_relayed", 1),
  workspace_sync_open_terminal: notImpl("workspace_sync_open_terminal", 1),
  workspace_sync_enable: notImpl("workspace_sync_enable", 1),
  workspace_sync_reveal: notImpl("workspace_sync_reveal", 1),
  workspace_sync_set_wanted: notImpl("workspace_sync_set_wanted", 1),

  // ── Sidecar / engine lifecycle ────────────────────────────
  get_engine_port: notImpl("get_engine_port", 2),
  get_engine_token: notImpl("get_engine_token", 2),
  engine_data_problem: notImpl("engine_data_problem", 2),
  get_engine_root: notImpl("get_engine_root", 2),
  open_project_folder: notImpl("open_project_folder", 2),
  open_project_folder_path: notImpl("open_project_folder_path", 2),
  pick_project_folder: notImpl("pick_project_folder", 2),
  engine_reset_to_default: notImpl("engine_reset_to_default", 2),

  // ── Shell / system ────────────────────────────────────────
  shell_open_url: notImpl("shell_open_url", 3),
  resolve_open_item: notImpl("resolve_open_item", 3),
  reveal_in_finder: notImpl("reveal_in_finder", 3),
  open_item_default: notImpl("open_item_default", 3),
  open_in_terminal: notImpl("open_in_terminal", 3),
  open_agent_config: notImpl("open_agent_config", 3),
  open_install_terminal: notImpl("open_install_terminal", 3),
  list_code_fonts: notImpl("list_code_fonts", 1),
  detect_open_apps: notImpl("detect_open_apps", 3),
  choose_open_app: notImpl("choose_open_app", 3),
  remove_open_app: notImpl("remove_open_app", 3),
  undo_remove_open_app: notImpl("undo_remove_open_app", 3),
  native_app_icons: notImpl("native_app_icons", 3),
  native_app_names: notImpl("native_app_names", 3),
  tool_artwork_images: notImpl("tool_artwork_images", 3),
  open_in_app: notImpl("open_in_app", 3),
  cloud_workspace_capability: notImpl("cloud_workspace_capability", 3),
  cloud_catalog_stream_state: notImpl("cloud_catalog_stream_state", 3),
  cloud_account_stream_follow: notImpl("cloud_account_stream_follow", 3),
  cloud_account_stream_state: notImpl("cloud_account_stream_state", 3),
  cloud_account_stream_behind: notImpl("cloud_account_stream_behind", 3),
  cloud_account_stream_live: notImpl("cloud_account_stream_live", 3),
  cloud_chat_cache: notImpl("cloud_chat_cache", 3),

  // ── WorkOS session at rest — main owns the full token pair; the renderer only
  // ever gets a live access token or decoded identity claims. Main writes the
  // pair after its own PKCE exchange (no renderer-reachable install command),
  // so an XSS can't plant forged tokens. See
  // apps/desktop/electron/ipc/commands/auth-session.ts. (legacy auth_storage_*/
  // auth_open_signin/get_session/sign_out removed across the 2026-06 and
  // 2026-07 auth rebuilds.)
  auth_get_access_token: notImpl("auth_get_access_token", 5),
  auth_get_session_user: notImpl("auth_get_session_user", 5),
  auth_clear_session: notImpl("auth_clear_session", 5),
  auth_sign_out_everywhere: notImpl("auth_sign_out_everywhere", 5),
  // Multi-account: list and switch signed-in accounts; tokens never cross IPC.
  auth_list_accounts: notImpl("auth_list_accounts", 5),
  auth_switch_account: notImpl("auth_switch_account", 5),
  auth_start_signin: notImpl("auth_start_signin", 5),
  auth_cancel_signin: notImpl("auth_cancel_signin", 5),
  auth_security_revalidate: notImpl("auth_security_revalidate", 5),

  // ── Keychain / CSS / skills / localhost ────────────
  opencode_provider_keys: notImpl("opencode_provider_keys", 1),
  keychain_set: notImpl("keychain_set", 5),
  keychain_get: notImpl("keychain_get", 5),
  keychain_has: notImpl("keychain_has", 5),
  keychain_delete: notImpl("keychain_delete", 5),
  agent_context_files: notImpl("agent_context_files", 9),
  agent_memory_files: notImpl("agent_memory_files", 9),
  pick_css_file: notImpl("pick_css_file", 5),
  read_css_file: notImpl("read_css_file", 5),
  write_css_file: notImpl("write_css_file", 5),
  read_file: notImpl("read_file", 5),
  read_file_range: notImpl("read_file_range", 5),
  file_media_open: notImpl("file_media_open", 5),
  file_media_close: notImpl("file_media_close", 5),
  file_media_reply: notImpl("file_media_reply", 5),
  file_media_download: notImpl("file_media_download", 5),
  artifact_open: notImpl("artifact_open", 5),
  artifact_close: notImpl("artifact_close", 5),
  open_media_default: notImpl("open_media_default", 5),
  read_image_thumbnail: notImpl("read_image_thumbnail", 5),
  write_file: notImpl("write_file", 5),
  skills_list: notImpl("skills_list", 5),
  agent_commands_list: notImpl("agent_commands_list", 5),
  discover_localhost_services: notImpl("discover_localhost_services", 5),

  // ── Structured app logs (feedback / debugging) ────────────
  // Renderer console batches in; scrubbed recent tail out (feedback
  // attachment) or exported to a temp .jsonl and opened (View button).
  log_submit: notImpl("log_submit", 0),
  logs_recent: notImpl("logs_recent", 0),
  logs_export_open: notImpl("logs_export_open", 0),

  // ── Notifications / updater / process ─────────────────────
  notify_send: notImpl("notify_send", 8),
  process_metrics_snapshot: notImpl("process_metrics_snapshot", 8),
  process_diagnostics_report: notImpl("process_diagnostics_report", 8),
  renderer_memory_report: notImpl("renderer_memory_report", 8),
  updater_check: notImpl("updater_check", 8),
  updater_install: notImpl("updater_install", 8),
  updater_status: notImpl("updater_status", 8),
  updater_require: notImpl("updater_require", 8),
  // Remote workspaces: the window's only path to a host (gated in main).
  remote_hosts_feature: notImpl("remote_hosts_feature", 1),
  remote_hosts_list: notImpl("remote_hosts_list", 1),
  remote_hosts_mac_access: notImpl("remote_hosts_mac_access", 1),
  remote_hosts_mac_leave: notImpl("remote_hosts_mac_leave", 1),
  remote_hosts_connect: notImpl("remote_hosts_connect", 1),
  remote_hosts_disconnect: notImpl("remote_hosts_disconnect", 1),
  remote_hosts_watch: notImpl("remote_hosts_watch", 1),
  remote_hosts_operate: notImpl("remote_hosts_operate", 1),
  remote_hosts_read: notImpl("remote_hosts_read", 1),
  remote_hosts_open_workspace: notImpl("remote_hosts_open_workspace", 1),
  remote_hosts_page: notImpl("remote_hosts_page", 1),
  remote_hosts_prompts: notImpl("remote_hosts_prompts", 1),
  remote_hosts_files: notImpl("remote_hosts_files", 1),
  remote_hosts_history: notImpl("remote_hosts_history", 1),
  remote_hosts_answer: notImpl("remote_hosts_answer", 1),
  remote_hosts_handout: notImpl("remote_hosts_handout", 1),
  remote_hosts_pending: notImpl("remote_hosts_pending", 1),
  remote_hosts_ssh_identity: notImpl("remote_hosts_ssh_identity", 1),
  remote_hosts_ssh_scan: notImpl("remote_hosts_ssh_scan", 1),
  remote_hosts_pair: notImpl("remote_hosts_pair", 1),
  remote_hosts_local_devices: notImpl("remote_hosts_local_devices", 1),
  remote_hosts_consent_answer: notImpl("remote_hosts_consent_answer", 1),
  remote_hosts_pair_answer: notImpl("remote_hosts_pair_answer", 1),
  remote_hosts_pair_cancel: notImpl("remote_hosts_pair_cancel", 1),
  remote_hosts_pairings: notImpl("remote_hosts_pairings", 1),
  remote_hosts_pair_recover: notImpl("remote_hosts_pair_recover", 1),
  remote_hosts_pair_abandon: notImpl("remote_hosts_pair_abandon", 1),
  remote_hosts_forget: notImpl("remote_hosts_forget", 1),
  remote_hosts_remove_machine: notImpl("remote_hosts_remove_machine", 1),
  remote_hosts_github: notImpl("remote_hosts_github", 1),
  remote_hosts_resync: notImpl("remote_hosts_resync", 1),
  remote_hosts_uncertain: notImpl("remote_hosts_uncertain", 1),
  remote_hosts_uncertain_status: notImpl("remote_hosts_uncertain_status", 1),
  remote_hosts_uncertain_retry: notImpl("remote_hosts_uncertain_retry", 1),
  remote_hosts_uncertain_dismiss: notImpl("remote_hosts_uncertain_dismiss", 1),
  process_relaunch: notImpl("process_relaunch", 8),
  system_idle_time: notImpl("system_idle_time", 8),
  quit_confirm_report: notImpl("quit_confirm_report", 8),
  quit_confirm_get: notImpl("quit_confirm_get", 8),
  quit_confirm_set: notImpl("quit_confirm_set", 8),

  // ── Agent attachment staging and context graph ───────────────
  // Moves base64 attachment bytes into the workspace's .context.
  // A file-write, not chat storage. Write-only: the graph is append-only
  // from the app (files leave it only via the user deleting them on disk).
  agent_attachment_write: notImpl("agent_attachment_write", 8),
  design_export_png: notImpl("design_export_png", 8),
  design_capture_acquire: notImpl("design_capture_acquire", 8),
  design_capture_release: notImpl("design_capture_release", 8),

  // Agent transcript and chat-list channels were removed — that storage
  // moved to the engine's Zeros DB (reached over the bridge).

  // ── Iframe browser ────────────────────────────────────────
  "iframe:clear-cache": notImpl("iframe:clear-cache", 0),
  "iframe:clear-cookies": notImpl("iframe:clear-cookies", 0),
  "iframe-picker:capture-region": notImpl("iframe-picker:capture-region", 0),
  "html-frame:place-picker": notImpl("html-frame:place-picker", 0),
  "browser:reinject-picker": notImpl("browser:reinject-picker", 0),
  "browser:authorize-preview-origin": notImpl(
    "browser:authorize-preview-origin",
    0,
  ),
  "browser:revoke-preview-origin": notImpl("browser:revoke-preview-origin", 0),
  "browser:control-iframe": notImpl("browser:control-iframe", 0),
  "browser:list-local-servers": notImpl("browser:list-local-servers", 0),
  "browser:open-window": notImpl("browser:open-window", 0),
  "browser:inspect-frame": notImpl("browser:inspect-frame", 0),
  browser_confirmation_respond: notImpl("browser_confirmation_respond", 0),
  browser_confirmation_requests: notImpl("browser_confirmation_requests", 0),
  browser_session_appearance: notImpl("browser_session_appearance", 0),
  browser_session_attach: notImpl("browser_session_attach", 0),
  browser_session_capture: notImpl("browser_session_capture", 0),
  browser_session_close: notImpl("browser_session_close", 0),
  browser_session_park: notImpl("browser_session_park", 0),
  browser_session_states: notImpl("browser_session_states", 0),
  browser_session_detach: notImpl("browser_session_detach", 0),
  browser_session_control: notImpl("browser_session_control", 0),
  browser_session_restore: notImpl("browser_session_restore", 0),
  browser_session_stop: notImpl("browser_session_stop", 0),
  browser_session_take_over: notImpl("browser_session_take_over", 0),
  browser_session_resume: notImpl("browser_session_resume", 0),
  browser_session_reveal_download: notImpl("browser_session_reveal_download", 0),
  browser_session_sign_in: notImpl("browser_session_sign_in", 0),
  browser_session_continue_certificate: notImpl(
    "browser_session_continue_certificate",
    0,
  ),
  "browser:frame-sign-in": notImpl("browser:frame-sign-in", 0),
  "browser:frame-continue-certificate": notImpl(
    "browser:frame-continue-certificate",
    0,
  ),
  "browser:downloads": notImpl("browser:downloads", 0),
  "browser:download-answer": notImpl("browser:download-answer", 0),
  "browser:download-stop": notImpl("browser:download-stop", 0),
  "browser:download-reveal": notImpl("browser:download-reveal", 0),
  "browser:download-tabs-closed": notImpl("browser:download-tabs-closed", 0),
  "browser:download-settings": notImpl("browser:download-settings", 0),
  "browser:download-permission": notImpl("browser:download-permission", 0),
  "browser:download-folder": notImpl("browser:download-folder", 0),
  "browser:frame-permission-answer": notImpl(
    "browser:frame-permission-answer",
    0,
  ),
  browser_ui_preferences_update: notImpl("browser_ui_preferences_update", 0),

  // ── Agent control: rollout, app approvals and computer use ─
  agent_control_availability_update: notImpl(
    "agent_control_availability_update",
    0,
  ),
  agent_control_confirmation_respond: notImpl(
    "agent_control_confirmation_respond",
    0,
  ),
  agent_control_confirmation_requests: notImpl(
    "agent_control_confirmation_requests",
    0,
  ),
  computer_use_preferences_update: notImpl("computer_use_preferences_update", 0),
  computer_use_state: notImpl("computer_use_state", 0),
  computer_use_status: notImpl("computer_use_status", 0),
  computer_use_permissions_request: notImpl(
    "computer_use_permissions_request",
    0,
  ),
  computer_use_permissions_open: notImpl("computer_use_permissions_open", 0),
  computer_use_choose_app: notImpl("computer_use_choose_app", 0),

  // ── Simulator tabs (DeviceHub; see ipc/commands/simulators.ts) ──
  simulator_hub_state: notImpl("simulator_hub_state", 0),
  simulator_hub_refresh: notImpl("simulator_hub_refresh", 0),
  simulator_boot_warnings: notImpl("simulator_boot_warnings", 0),
  simulator_boot: notImpl("simulator_boot", 0),
  simulator_boot_cancel: notImpl("simulator_boot_cancel", 0),
  simulator_shutdown: notImpl("simulator_shutdown", 0),
  simulator_view_start: notImpl("simulator_view_start", 0),
  simulator_view_stop: notImpl("simulator_view_stop", 0),
  simulator_input: notImpl("simulator_input", 0),
  simulator_touch: notImpl("simulator_touch", 0),
  simulator_appearance: notImpl("simulator_appearance", 0),
  simulator_appearance_set: notImpl("simulator_appearance_set", 0),
  simulator_keep_running: notImpl("simulator_keep_running", 0),
  simulator_runtime_install: notImpl("simulator_runtime_install", 0),
  simulator_runtime_install_cancel: notImpl("simulator_runtime_install_cancel", 0),
  simulator_android_device_create: notImpl("simulator_android_device_create", 0),
  simulator_android_studio_open: notImpl("simulator_android_studio_open", 0),
  simulator_preferences_update: notImpl("simulator_preferences_update", 0),
  simulator_device_shape: notImpl("simulator_device_shape", 0),
  simulator_rotate: notImpl("simulator_rotate", 0),
  simulator_agent_state: notImpl("simulator_agent_state", 0),
  simulator_agent_stop: notImpl("simulator_agent_stop", 0),
  simulator_screenshot: notImpl("simulator_screenshot", 0),
  simulator_recording_start: notImpl("simulator_recording_start", 0),
  simulator_recording_stop: notImpl("simulator_recording_stop", 0),
  simulator_recordings: notImpl("simulator_recordings", 0),
  simulator_capture_file: notImpl("simulator_capture_file", 0),
  simulator_capture_drag: notImpl("simulator_capture_drag", 0),
  simulator_recording_timeline: notImpl("simulator_recording_timeline", 0),
  simulator_annotation_snapshot: notImpl("simulator_annotation_snapshot", 0),

  // ── Workspace lifecycle ──────────────────────────────────
  // (lifecycle list/create/archive/etc. moved to the engine bridge; only the
  //  repo-bootstrap + folder-inspect commands run on this IPC channel.)
  workspace_init_repo: notImpl("workspace_init_repo", 3.7),
  workspace_clone_list: notImpl("workspace_clone_list", 3.7),
  workspace_clone_forget: notImpl("workspace_clone_forget", 3.7),
  workspace_clone_cancel: notImpl("workspace_clone_cancel", 3.7),
  workspace_clone: notImpl("workspace_clone", 3.7),
  workspace_inspect_folder: notImpl("workspace_inspect_folder", 3.7),
  dialog_pick_folder: notImpl("dialog_pick_folder", 3.7),
  // The only git handler that stays in main after the single-writer migration —
  // DB-FREE (lists files in a cwd via `git ls-files`, no workspace lookup). All
  // other git ops moved onto the engine bridge.
  git_list_files: notImpl("git_list_files", 3.7),

  // ── GitHub auth surfaces ──────────────────────────────────
  // (git read/write ops + PR create/list/review all moved to the engine
  //  bridge; only the GitHub-auth commands run on this IPC channel.)
  gh_auth_snapshot: notImpl("gh_auth_snapshot", 3.7),
  gh_app_cancel: notImpl("gh_app_cancel", 3.7),
  gh_cloud: notImpl("gh_cloud", 3.7),
  cloud_pr_status: notImpl("cloud_pr_status", 3.7),
  cloud_pr_discover: notImpl("cloud_pr_discover", 3.7),
  cloud_pr_review_diff: notImpl("cloud_pr_review_diff", 3.7),
  cloud_pr_check_annotations: notImpl("cloud_pr_check_annotations", 3.7),
  cloud_pr_check_log: notImpl("cloud_pr_check_log", 3.7),
  cloud_source_read: notImpl("cloud_source_read", 3.7),
  gh_app_connect: notImpl("gh_app_connect", 3.7),
  gh_method_select: notImpl("gh_method_select", 3.7),
  gh_pat_connect: notImpl("gh_pat_connect", 3.7),
  gh_pat_restore: notImpl("gh_pat_restore", 3.7),
  gh_method_disconnect: notImpl("gh_method_disconnect", 3.7),
  gh_credential_clear: notImpl("gh_credential_clear", 3.7),
  gh_agent_credentials_use_own: notImpl("gh_agent_credentials_use_own", 3.7),
  gh_settings_reset: notImpl("gh_settings_reset", 3.7),

  // ── Custom window chrome (drag + zoom via JS, not CSS drag region) ─
  // See apps/desktop/electron/ipc/commands/window.ts for the rationale (macOS
  // -webkit-app-region: drag swallows clicks, blocking popover
  // dismissal — we own drag in JS instead).
  window_drag_start: notImpl("window_drag_start", 0),
  window_drag_end: notImpl("window_drag_end", 0),
  window_zoom_toggle: notImpl("window_zoom_toggle", 0),
  window_close: notImpl("window_close", 0),
  // Theme plumbing (registered in commands/command-registry.ts): the renderer reports the
  // resolved --bg1 hex + theme mode so the native window chrome matches. They
  // were registered via setCommand without a table entry, which warned
  // "registering new command not in table" on every launch (see the packaged
  // app's main.log) — harmless, but noise that looks like a bug in the field.
  window_set_background: notImpl("window_set_background", 0),
  appearance_set_mode: notImpl("appearance_set_mode", 0),
  app_zoom_set: notImpl("app_zoom_set", 0),
  shortcuts_get: notImpl("shortcuts_get", 0),
  shortcuts_save: notImpl("shortcuts_save", 0),
  shortcuts_record: notImpl("shortcuts_record", 0),
  shortcuts_open_settings: notImpl("shortcuts_open_settings", 0),
};

export function listCommandNames(): string[] {
  return Object.keys(commandTable).sort();
}

/** Called from main.ts after app.whenReady. Idempotent — re-registering
 *  removes the previous handler first. */
export function registerIpcHandlers(): void {
  ipcMain.removeAllListeners("zeros:local-development");
  ipcMain.on("zeros:local-development", (event) => {
    event.returnValue = IS_LOCAL_DEVELOPMENT;
  });
  ipcMain.removeHandler(IPC_INVOKE_CHANNEL);
  ipcMain.handle(IPC_INVOKE_CHANNEL, async (event, raw: unknown) => {
    if (!raw || typeof raw !== "object") {
      throw new Error("[Zeros] IPC: payload must be an object");
    }
    const { cmd, args } = raw as {
      cmd?: string;
      args?: Record<string, unknown>;
    };
    if (!cmd || typeof cmd !== "string") {
      throw new Error("[Zeros] IPC: missing 'cmd' string");
    }
    // Native admission, never a renderer selector. Provider CLI/PAT credentials
    // remain available; Zeros account and hosted services cannot run in Local.
    if (
      IS_LOCAL_DEVELOPMENT &&
      (cmd.startsWith("auth_") ||
        cmd.startsWith("cloud_") ||
        ["gh_app_connect", "gh_cloud"].includes(cmd))
    ) {
      throw new Error("Account and cloud services are unavailable in Zeros Local.");
    }
    const handler = commandTable[cmd];
    if (!handler) {
      throw new Error(
        `[Zeros] IPC: unknown command "${cmd}". Expected one of ${
          Object.keys(commandTable).length
        } registered commands.`,
      );
    }
    return await handler(args ?? {}, event);
  });
}

/** Replace a single command's handler. Used by later phases to light up
 *  commands one at a time without touching the table above. */
export function setCommand(cmd: string, handler: CommandHandler): void {
  if (!(cmd in commandTable)) {
    // Allow new commands to be added, but warn
    // on unexpected names so typos don't silently succeed.
    console.warn(`[Zeros] registering new command not in table: ${cmd}`);
  }
  commandTable[cmd] = handler;
}
