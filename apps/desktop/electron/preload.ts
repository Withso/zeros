// ──────────────────────────────────────────────────────────
// Zeros Electron — preload bridge
// ──────────────────────────────────────────────────────────
//
// Exposes `window.__ZEROS_NATIVE__` to the renderer via contextBridge.
// The API keeps the old native `invoke()` + `listen()` shape so the React
// facade in apps/desktop/src/renderer/platform/runtime.ts can use one call surface.
//
// Channel conventions:
//   zeros:invoke   — renderer → main request/response (ipcRenderer.invoke)
//   zeros:event    — main → renderer fan-out ({name, payload} envelope)
//   zeros:event-listening — renderer → main: which events the page listens for
// ──────────────────────────────────────────────────────────

import { contextBridge, ipcRenderer, webFrame, webUtils, type IpcRendererEvent } from "electron";
import { isAppearanceMode } from "./appearance-mode";
import type { RendererNativeMemory, RendererProcessMemory } from "../shared/renderer-memory";

const INVOKE_CHANNEL = "zeros:invoke";
const EVENT_CHANNEL = "zeros:event";
const LISTENING_CHANNEL = "zeros:event-listening";

// The bridge used to forward any command string to main's full command
// table, so a single renderer XSS could reach every privileged command (token
// theft, fs, shell). We now allowlist exactly the commands the renderer
// actually invokes — derived from every `nativeInvoke(...)` / `.invoke(...)`
// call site in src/. A command not on this list is rejected here, before it
// reaches main, shrinking the XSS-reachable surface from ~115 commands to these.
//
// Maintenance: when the renderer starts calling a NEW main command, add it here
// (otherwise the call throws "command not permitted"). Git-write / PR / detach /
// chat-persistence ops are deliberately ABSENT — they run on the engine bridge,
// not this IPC channel, so they must never be reachable from page script here.
// `scripts/check-preload-allowlist.mjs` (pnpm check:preload) enforces that this
// set matches the commands actually invoked under src/, so it can't drift — a
// missing entry silently breaks a feature; a stale one widens the XSS surface.
const ALLOWED_COMMANDS = new Set<string>([
  "agent_attachment_write",
  "agent_commands_list",
  "appearance_set_mode",
  "app_zoom_set",
  "shortcuts_get",
  "shortcuts_save",
  "shortcuts_record",
  "shortcuts_open_settings",
  "agent_context_files",
  "app_info",
  "edit_history",
  "full_disk_access_status",
  "full_disk_access_open_settings",
  "local_storage_cancel",
  "local_storage_clear_cache",
  "local_storage_measure",
  "terminal_history",
  "local_storage_reveal",
  "keep_awake_get",
  "keep_awake_set",
  "keep_awake_activity",
  // Local commands: main owns decisions and execution; these relay choices and read state.
  "local_commands_approvals",
  "local_commands_elsewhere",
  "local_commands_decide",
  "local_commands_notify",
  "local_commands_always_get",
  "local_commands_always_set",
  "local_commands_device",
  "local_commands_connect",
  "local_commands_disconnect",
  "device_pairing_issue",
  "device_pairing_read",
  "device_pairing_confirm",
  "device_pairing_cancel",
  "notify_user_attention",
  "notify_user_agent",
  "notify_user_enabled",
  "notify_user_permission",
  "notify_user_open_settings",
  "notify_user_ask",
  "notify_user_view",
  "notify_user_badge",
  "notify_user_take_open",
  "notify_user_take_toasts",
  "workspace_sync_statuses",
  "workspace_sync_archived_cleanups",
  "workspace_sync_remove_archived_files",
  "workspace_sync_keep_archived_files",
  "workspace_sync_choose",
  "cloud_terminal_open",
  "cloud_terminal_send",
  "cloud_terminal_detach",
  "cloud_terminal_views",
  "cloud_read_dial",
  "cloud_design_dial",
  "cloud_design_request",
  "cloud_design_engine_request",
  "cloud_design_cancel",
  "cloud_read_request",
  "cloud_read_cancel",
  "cloud_read_relayed",
  "workspace_sync_stop",
  "workspace_sync_open_terminal",
  "workspace_sync_enable",
  "workspace_sync_reveal",
  "workspace_sync_set_wanted",
  "local_navigation_ready",
  "cursor_subscription",
  "provider_subscription",
  "antigravity_settings",
  "cloud_provider_auth",
  "cloud_provider_import_mac_key",
  "cloud_environment_local",
  "auth_cancel_signin",
  "auth_clear_session",
  "auth_get_access_token",
  "auth_get_session_user",
  "auth_list_accounts",
  "auth_security_revalidate",
  "auth_sign_out_everywhere",
  "auth_start_signin",
  "auth_switch_account",
  "cloud_catalog_stream_state",
  "cloud_account_stream_follow",
  "cloud_account_stream_state",
  "cloud_account_stream_behind",
  "cloud_account_stream_live",
  "cloud_workspace_capability",
  "cloud_chat_cache",
  "list_code_fonts",
  "detect_open_apps",
  "choose_open_app",
  "remove_open_app",
  "undo_remove_open_app",
  "native_app_icons",
  "native_app_names",
  "tool_artwork_images",
  "design_export_png",
  "design_capture_acquire",
  "design_capture_release",
  "dialog_pick_folder",
  "engine_reset_to_default",
  "engine_data_problem",
  "get_engine_port",
  "get_engine_root",
  "get_engine_token",
  "gh_auth_snapshot",
  "gh_app_cancel",
  "gh_cloud",
  "cloud_pr_status",
  "cloud_pr_discover",
  "cloud_pr_review_diff",
  "cloud_pr_check_annotations",
  "cloud_pr_check_log",
  "cloud_source_read",
  "gh_app_connect",
  "gh_method_select",
  "gh_pat_connect",
  "gh_pat_restore",
  "gh_method_disconnect",
  "gh_credential_clear",
  "gh_agent_credentials_use_own",
  "gh_settings_reset",
  "git_list_files",
  "keychain_delete",
  "keychain_get",
  "keychain_has",
  "opencode_provider_keys",
  "keychain_set",
  "log_submit",
  "logs_export_open",
  "logs_recent",
  "notify_send",
  "open_agent_config",
  "open_in_app",
  "open_in_terminal",
  "open_install_terminal",
  "pick_project_folder",
  "process_diagnostics_report",
  "process_metrics_snapshot",
  "renderer_memory_report",
  "read_file",
  "read_file_range",
  "file_media_open",
  "file_media_close",
  "file_media_reply",
  "file_media_download",
  "artifact_open",
  "artifact_close",
  "open_media_default",
  "read_image_thumbnail",
  "write_file",
  "resolve_open_item",
  "reveal_in_finder",
  "open_item_default",
  "shell_open_url",
  "skills_list",
  "system_idle_time",
  "quit_confirm_report",
  "quit_confirm_get",
  "quit_confirm_set",
  "updater_check",
  "updater_install",
  "updater_status",
  "updater_require",
  "remote_hosts_feature",
  "remote_hosts_list",
  "remote_hosts_mac_access",
  "remote_hosts_mac_leave",
  "remote_hosts_connect",
  "remote_hosts_disconnect",
  "remote_hosts_watch",
  "remote_hosts_operate",
  "remote_hosts_read",
  "remote_hosts_open_workspace",
  "remote_hosts_page",
  "remote_hosts_prompts",
  "remote_hosts_files",
  "remote_hosts_history",
  "remote_hosts_answer",
  "remote_hosts_handout",
  "remote_hosts_pending",
  "remote_hosts_ssh_identity",
  "remote_hosts_ssh_scan",
  "remote_hosts_pair",
  "remote_hosts_local_devices",
  "remote_hosts_consent_answer",
  "remote_hosts_pair_answer",
  "remote_hosts_pair_cancel",
  "remote_hosts_pairings",
  "remote_hosts_pair_recover",
  "remote_hosts_pair_abandon",
  "remote_hosts_forget",
  "remote_hosts_remove_machine",
  "remote_hosts_github",
  "remote_hosts_resync",
  "remote_hosts_uncertain",
  "remote_hosts_uncertain_status",
  "remote_hosts_uncertain_retry",
  "remote_hosts_uncertain_dismiss",
  "window_drag_end",
  "window_drag_start",
  "window_set_background",
  "window_zoom_toggle",
  "window_close",
  "workspace_clone",
  "workspace_clone_list",
  "workspace_clone_forget",
  "workspace_clone_cancel",
  "workspace_init_repo",
  "workspace_inspect_folder",
  // Browser-tab + design-mode picker IPC — colon-namespaced
  // channels invoked from apps/desktop/src/renderer/features/browser/use-iframe-webview.ts. Omitting
  // these rejects cache/cookie clear, element screenshots, and picker
  // reinjection at the preload bridge (the bug this guard now prevents).
  "browser:reinject-picker",
  "browser:authorize-preview-origin",
  "browser:revoke-preview-origin",
  "browser:control-iframe",
  "browser:list-local-servers",
  "browser:open-window",
  "browser:inspect-frame",
  "browser:frame-sign-in",
  "browser:frame-continue-certificate",
  "browser:frame-permission-answer",
  // Downloads from the built-in browser; see electron/ipc/tab-downloads.ts.
  "browser:downloads",
  "browser:download-answer",
  "browser:download-stop",
  "browser:download-reveal",
  "browser:download-tabs-closed",
  "browser:download-settings",
  "browser:download-permission",
  "browser:download-folder",
  "browser_confirmation_respond",
  "browser_confirmation_requests",
  "browser_session_appearance",
  "browser_session_attach",
  "browser_session_capture",
  "browser_session_close",
  "browser_session_park",
  "browser_session_detach",
  "browser_session_control",
  "browser_session_restore",
  "browser_session_states",
  "browser_session_stop",
  "browser_session_take_over",
  "browser_session_resume",
  "browser_session_reveal_download",
  "browser_session_sign_in",
  "browser_session_continue_certificate",
  "browser_ui_preferences_update",
  // The agent control rollout, app/simulator approvals and computer use — the
  // Settings page and the chat's approval card answer these; see
  // features/agent-control/ and features/settings/agent-control-rollout.ts.
  "agent_control_availability_update",
  "agent_control_confirmation_respond",
  "agent_control_confirmation_requests",
  "computer_use_choose_app",
  "computer_use_permissions_open",
  "computer_use_permissions_request",
  "computer_use_preferences_update",
  "computer_use_state",
  "computer_use_status",
  // Simulator tabs, their agent control bar, captures and the idle-shutdown
  // toasts; see features/simulators/.
  "simulator_agent_state",
  "simulator_agent_stop",
  "simulator_android_device_create",
  "simulator_android_studio_open",
  "simulator_annotation_snapshot",
  "simulator_appearance",
  "simulator_appearance_set",
  "simulator_boot",
  "simulator_boot_cancel",
  "simulator_boot_warnings",
  "simulator_capture_drag",
  "simulator_capture_file",
  "simulator_device_shape",
  "simulator_hub_refresh",
  "simulator_hub_state",
  "simulator_input",
  "simulator_keep_running",
  "simulator_preferences_update",
  "simulator_recording_start",
  "simulator_recording_stop",
  "simulator_recording_timeline",
  "simulator_recordings",
  "simulator_rotate",
  "simulator_runtime_install",
  "simulator_runtime_install_cancel",
  "simulator_screenshot",
  "simulator_shutdown",
  "simulator_touch",
  "simulator_view_start",
  "simulator_view_stop",
  "iframe-picker:capture-region",
  "html-frame:place-picker",
  "iframe:clear-cache",
  "iframe:clear-cookies",
]);

interface ZerosEventEnvelope {
  name: string;
  payload: unknown;
}

/** Subscribers keyed by event name. Each entry is a Set of handlers so
 *  duplicate subscribes deliver once per handler (matches the legacy
 *  native `listen()` behavior — each subscription is independent). */
const subscribers = new Map<string, Set<(payload: unknown) => void>>();

// Main sends some events only to a page that listens for them (ipc/window-requests.ts). One word per turn, so that a
// listener that is replaced at once never counts as gone.
const PAGE = Math.random();
const told = new Set<string>();
const changed = new Set<string>();
function listeningChanged(name: string): void {
  changed.add(name);
  if (changed.size > 1) return;
  queueMicrotask(() => {
    const on = [...changed].filter((event) => subscribers.has(event) && !told.has(event));
    const off = [...changed].filter((event) => !subscribers.has(event) && told.has(event));
    changed.clear();
    for (const event of on) told.add(event);
    for (const event of off) told.delete(event);
    if (on.length || off.length) ipcRenderer.send(LISTENING_CHANNEL, { page: PAGE, on, off });
  });
}

// ONE ipcRenderer listener fans out to name-specific subscribers. We
// never remove this (lifetime = preload), so no leaks; individual
// handlers are removed from the Sets when callers unsubscribe.
ipcRenderer.on(
  EVENT_CHANNEL,
  (_event: IpcRendererEvent, envelope: ZerosEventEnvelope) => {
    if (!envelope || typeof envelope.name !== "string") return;
    const set = subscribers.get(envelope.name);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(envelope.payload);
      } catch (err) {
        // A bad subscriber shouldn't kill the fan-out.
        console.error(
          `[Zeros] event handler threw for "${envelope.name}":`,
          err,
        );
      }
    }
  },
);

const quitPreparers = new Set<() => Promise<void>>();
ipcRenderer.on("zeros:prepare-attachment-quit", (_event, token: unknown) => {
  if (typeof token !== "string") return;
  void Promise.allSettled([...quitPreparers].map(prepare => Promise.resolve().then(prepare)))
    .then(() => ipcRenderer.send("zeros:attachment-quit-ready", token));
});

const bridge = {
  // A synchronous metadata snapshot is available before page scripts run.
  // Main is authoritative; argv and renderer/Vite flags cannot opt in.
  localDevelopment: ipcRenderer.sendSync("zeros:local-development") === true,
  // Only the main window declares its fixed visual-zoom/scrolling contract.
  asyncCanvasWheel: process.argv.includes("--zeros-async-canvas-wheel"),
  // The saved zoom can still read as 1 during preload. Read it synchronously
  // when the renderer installs its layout variables before the first render.
  getZoomFactor(): number {
    return webFrame.getZoomFactor();
  },
  maintainAttachmentSources(retainedIds: string[]): Promise<string[]> {
    return ipcRenderer.invoke("zeros:attachment-source-maintenance", retainedIds);
  },
  beforeQuit(prepare: () => Promise<void>): () => void {
    quitPreparers.add(prepare);
    return () => { quitPreparers.delete(prepare); };
  },
  /** Where a dropped or pasted item lives, so a workspace folder can become a
   * mention. Reading a path grants main nothing. */
  pathForFile(file: File): string | null {
    return webUtils.getPathForFile(file) || null;
  },
  /** Accept a genuine DOM File, never a renderer-supplied filesystem path. */
  prepareAttachmentFile(file: File, id: string): Promise<string | null> {
    const path = webUtils.getPathForFile(file);
    return path
      ? ipcRenderer.invoke("zeros:attachment-source", { path, size: file.size, id })
      : Promise.resolve(null);
  },
  /** A dropped DOM File's path when it is a folder; null for a file. */
  droppedFolderPath(file: File): Promise<string | null> {
    const path = webUtils.getPathForFile(file);
    return path
      ? ipcRenderer.invoke("zeros:dropped-folder", path)
      : Promise.resolve(null);
  },
  /** The given absolute paths that are still folders on disk. */
  existingFolders(paths: string[]): Promise<string[]> {
    return ipcRenderer.invoke("zeros:existing-folders", paths);
  },
  /** Numbers only, for the `[Zeros rendermem]` line: this renderer's native
   *  memory that the page's JS heap figure leaves out. */
  memoryBreakdown(): RendererNativeMemory {
    const heap = process.getHeapStatistics();
    const cache = webFrame.getResourceUsage();
    return {
      jsHeapTotalBytes: heap.totalHeapSize * 1024,
      v8MallocedBytes: heap.mallocedMemory * 1024,
      blinkBytes: process.getBlinkMemoryInfo().allocated * 1024,
      imageCacheBytes: cache.images.size,
      scriptCacheBytes: cache.scripts.size,
    };
  },
  /** Numbers only: this renderer's private/shared split in bytes. macOS reports no resident set. */
  async processMemory(): Promise<RendererProcessMemory> {
    const info = await process.getProcessMemoryInfo();
    return {
      processPrivateBytes: info.private * 1024,
      processSharedBytes: info.shared * 1024,
      processResidentBytes: (info.residentSet ?? 0) * 1024,
    };
  },
  /** Call a main-process command. Args is passed through as the single
   *  object payload the handler receives (mirrors the native invoke shape).
   *  Only allowlisted commands are forwarded; anything else is rejected
   *  here so a renderer XSS can't reach the full privileged command table. */
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    if (typeof cmd !== "string" || !ALLOWED_COMMANDS.has(cmd)) {
      return Promise.reject(
        new Error(`[Zeros] command not permitted: "${cmd}"`),
      );
    }
    return ipcRenderer.invoke(INVOKE_CHANNEL, { cmd, args });
  },

  /** Subscribe to a named event. Returns an unsubscribe function. */
  on<T = unknown>(
    eventName: string,
    handler: (payload: T) => void,
  ): () => void {
    let set = subscribers.get(eventName);
    if (!set) {
      set = new Set();
      subscribers.set(eventName, set);
      listeningChanged(eventName);
    }
    const wrapped = (p: unknown) => handler(p as T);
    set.add(wrapped);
    return () => {
      set!.delete(wrapped);
      if (set!.size > 0 || subscribers.get(eventName) !== set) return;
      subscribers.delete(eventName);
      listeningChanged(eventName);
    };
  },
};

contextBridge.exposeInMainWorld("__ZEROS_NATIVE__", bridge);

if (process.argv.includes("--zeros-transcript-paint-benchmark")) {
  contextBridge.exposeInMainWorld("__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__", true);
}

// Durable appearance-mode fallback (see window.ts appearance section).
// main passes the userData-persisted theme mode via additionalArguments;
// exposing it here (preloads run before ANY page script, including the
// index.html pre-paint stamp) lets the stamp + the appearance store
// recover the right theme when localStorage was purged (it lives in the
// OS-purgeable Caches dir). Sandboxed preloads still get process.argv.
const appearanceArg = process.argv.find((a) =>
  a.startsWith("--zeros-appearance-mode="),
);
const appearanceMode = appearanceArg?.split("=")[1];
if (isAppearanceMode(appearanceMode)) {
  contextBridge.exposeInMainWorld("__ZEROS_APPEARANCE_MODE__", appearanceMode);
}

console.log("[Zeros] preload: __ZEROS_NATIVE__ exposed on window");
