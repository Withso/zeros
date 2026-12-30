
import { app, BrowserWindow, dialog, Menu, shell, type MenuItemConstructorOptions } from "electron";
import { setAppZoom, stepAppZoom } from "./app-zoom";
import { CHANGELOG_URL } from "../shared/changelog-url";
import { parseShortcut, shortcutAccelerator } from "../shared/shortcut-keys";
import type { ShortcutId } from "../shared/shortcut-table";
import { channel } from "../src/engine/runtime";
import { fixtureWorkflowTarget, runDevWorkOSFixtureWorkflow } from "./dev-workos-fixture-workflow";
import { controlPlaneBaseUrl } from "./workos-desktop-account";
import { devToolsAccelerator, toggleDevTools } from "./devtools";
import { editHistoryItem } from "./edit-history";
import { getMainWindow, tellWindow } from "./ipc/events";
import { IS_DEV, IS_LOCAL_DEVELOPMENT } from "./runtime-mode";
import { shortcutStates } from "./shortcuts-store";
import {
  getUpdaterStatus,
  installStagedUpdate,
  subscribeUpdaterStatus,
  type UpdaterStatusSnapshot,
} from "./updater";
import { runWindowCommand, type WindowCommand } from "./window-command";

/** Available and downloading share a phase because autoDownload starts immediately. */
export function updateMenuItemView(status: UpdaterStatusSnapshot): {
  label: string;
  enabled: boolean;
  action: "check" | "install" | "none";
} {
  switch (status.kind) {
    case "checking":
      return { label: "Checking for Updates…", enabled: false, action: "none" };
    case "available":
    case "downloading":
      return { label: "Downloading…", enabled: false, action: "none" };
    case "ready":
      return { label: "Restart to Update", enabled: true, action: "install" };
    default:
      return { label: "Check for Updates", enabled: true, action: "check" };
  }
}

function appCommandItem(
  label: string,
  shortcut: ShortcutId,
  command: WindowCommand,
  options: { windowOwnsKey?: boolean } = {},
): MenuItemConstructorOptions {
  return {
    label,
    enabled: appCommandsEnabled,
    ...menuKeys(shortcut, options.windowOwnsKey),
    click: () => runWindowCommand(command),
  };
}

/** A command's keys as its menu item shows them, or none while it is off. */
function menuKeys(id: ShortcutId, windowOwnsKey = false): Pick<MenuItemConstructorOptions, "accelerator" | "registerAccelerator"> {
  const now = shortcutStates().get(id)?.now;
  const accelerator = now && shortcutAccelerator(now.keys);
  if (!accelerator) return {};
  if (!now.code && !windowOwnsKey) return { accelerator };
  // On a Mac the menu runs keys without Command before the window sees them, so it can't leave them to a terminal, a
  // text field or Design, nor tell a held key from a pressed one.
  if (now.code && !parseShortcut(now.keys).meta) return {};
  // The window owns this key (the Design canvas can bold text with it); the
  // menu only shows it. macOS ignores this option and sends the presses the
  // window's page doesn't see.
  return { accelerator, registerAccelerator: false };
}

let menuInstalled = false;
let appCommandsEnabled = IS_LOCAL_DEVELOPMENT;
let keysPaused = false;
let rebuild = () => {};
let fixtureWorkflowRunning = false;

async function runFixtureWorkflow(target: NonNullable<ReturnType<typeof fixtureWorkflowTarget>>) {
  if (fixtureWorkflowRunning) return;
  fixtureWorkflowRunning = true;
  try {
    const selection = await dialog.showOpenDialog({
      title: "Choose Dev Fixture Assignment",
      properties: ["openFile"],
    });
    const file = selection.filePaths[0];
    if (selection.canceled || !file) return;
    const { getValidAccessTokenForMain } = await import("./ipc/commands/auth-session");
    const result = await runDevWorkOSFixtureWorkflow(target, file, getValidAccessTokenForMain);
    const message = {
      completed: "Dev fixture workflow completed.",
      denied: "This account cannot use the selected Dev fixture assignment.",
      invalid_assignment: "Choose a private assignment file for this Dev preview lease.",
      sign_in_required: "Sign in to the assigned Dev fixture account first.",
      unavailable: "The Dev fixture workflow could not be confirmed. Retry with the same assignment.",
    }[result];
    await dialog.showMessageBox({ message, type: result === "completed" ? "info" : "warning" });
  } finally {
    fixtureWorkflowRunning = false;
  }
}

function currentFixtureTarget() {
  if (IS_LOCAL_DEVELOPMENT || channel() !== "dev") return null;
  try {
    return fixtureWorkflowTarget("dev", controlPlaneBaseUrl());
  } catch {
    return null;
  }
}

export function setAppMenuSignedIn(signedIn: boolean): void {
  const enabled = IS_LOCAL_DEVELOPMENT || signedIn;
  if (appCommandsEnabled === enabled) return;
  appCommandsEnabled = enabled;
  rebuild();
}

/** Shows the keys the commands have now. */
export function refreshAppMenu(): void {
  rebuild();
}

/** While a shortcut is being recorded, the menu bar must not run the pressed keys. */
export function setMenuKeysPaused(paused: boolean): void {
  if (keysPaused === paused) return;
  keysPaused = paused;
  rebuild();
}

export function installAppMenu(): void {
  // Idempotence guard: a second call would stack another status subscription
  // and rebuild the menu twice per transition.
  if (menuInstalled) return;
  menuInstalled = true;

  let updateItem = updateMenuItemView(getUpdaterStatus());

  // Rebuild only when the visible menu state changes, not for every download chunk.
  subscribeUpdaterStatus((status) => {
    const next = updateMenuItemView(status);
    if (
      next.label === updateItem.label &&
      next.enabled === updateItem.enabled &&
      next.action === updateItem.action
    ) {
      return;
    }
    updateItem = next;
    render();
  });

  rebuild = render;
  render();

  function render(): void {
    const fileSubmenu: MenuItemConstructorOptions[] = [
      {
        label: "Open Folder…",
        enabled: appCommandsEnabled,
        // macOS menu accelerators run before webContents: leave plain Cmd+O for
        // the renderer's open-in-default-app shortcut.
        ...menuKeys("open-folder"),
        // The renderer's shared flow registers the folder as a project, not just an engine root.
        click: () => tellWindow("menu-open-project", {}),
      },
    ];

    const fixtureTarget = currentFixtureTarget();
    if (fixtureTarget) {
      fileSubmenu.push({
        label: "Run Dev Fixture Workflow…",
        click: () => { void runFixtureWorkflow(fixtureTarget).catch(() => {}); },
      });
    }

    if (IS_DEV) {
      // Dev can lose preload during source rebuilds; offer recovery even if its
      // toast cannot mount. Cmd+Shift+R reaches the menu before Chromium's blocker,
      // while reloadIgnoringCache avoids preserving a stale bundle.
      fileSubmenu.push(
        { type: "separator" },
        {
          label: "Reload Window",
          accelerator: "CmdOrCtrl+Shift+R",
          click: (_menuItem, browserWindow) => {
            // The menu click handler types `browserWindow` as the base
            // BaseWindow (no webContents); narrow to BrowserWindow (which the app
            // only ever creates) before touching webContents.
            const win =
              browserWindow instanceof BrowserWindow
                ? browserWindow
                : BrowserWindow.getFocusedWindow();
            win?.webContents.reloadIgnoringCache();
          },
        },
      );
    }

    fileSubmenu.push(
      { type: "separator" },
      // ⌘W closes the workspace tab (renderer); the window takes ⇧⌘W.
      closeWindowItem(),
    );

    const template: MenuItemConstructorOptions[] = [
      //    app menu on Darwin). ──
      {
        label: "Zeros",
        submenu: [
          { role: "about", label: "About Zeros" },
          {
            label: updateItem.label,
            enabled: updateItem.enabled,
            click: () => {
              if (updateItem.action === "install") {
                // Ready state: apply the staged build now (quit → replace →
                // relaunch). Same path as the ready toast's Restart button.
                installStagedUpdate();
                return;
              }
              // Share the renderer's manual/background update feedback path.
              tellWindow("menu-check-for-updates", {});
            },
          },
          { type: "separator" },
          appCommandItem("Settings…", "open-settings", "settings"),
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide", label: "Hide Zeros" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: "Quit Zeros" },
        ],
      },

      {
        label: "File",
        submenu: fileSubmenu,
      },

      {
        label: "Edit",
        submenu: [
          editHistoryItem("undo"),
          editHistoryItem("redo"),
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          { type: "separator" },
          // Without its key: macOS would run a key of the menu bar before the window has seen it.
          { label: "Search Text in Files…", enabled: appCommandsEnabled, click: () => runWindowCommand("search-text") },
        ],
      },

      // Target the main window and detach DevTools: the built-in role targets the
      // focused window (possibly DevTools itself), and docking squeezes the layout.
      // Packaged menus omit reload because it tears down renderer subscriptions;
      // main also suppresses Chromium's default shortcuts. Dev recovery is above.
      {
        label: "View",
        submenu: [
          appCommandItem("Toggle Sidebar", "toggle-sidebar", "toggle-sidebar", { windowOwnsKey: true }),
          appCommandItem("Toggle Right Panel", "toggle-right-panel", "toggle-right-panel", { windowOwnsKey: true }),
          appCommandItem("Toggle Sidebar and Right Panel", "toggle-both-sides", "toggle-both-sides", { windowOwnsKey: true }),
          { type: "separator" },
          {
            label: "Toggle Developer Tools",
            accelerator: devToolsAccelerator(process.platform),
            // Always the app window, never `browserWindow` / getFocusedWindow():
            // the detached DevTools window holds focus while you're typing in the
            // console, and ⌥⌘I from there must close the panel, not inspect it.
            click: () => {
              toggleDevTools(getMainWindow());
            },
          },
          { type: "separator" },
          // Like the roles, plus the zoom is kept for the next launch (Settings › Appearance shows it).
          ...appZoomItems(),
          { type: "separator" },
          { role: "togglefullscreen" }, // Ctrl+Cmd+F
        ],
      },

      {
        label: "Window",
        submenu: [{ role: "minimize" }, { role: "zoom" }],
      },

      // The renderer owns these dialogs and their chords. No accelerators:
      // macOS registers one even with registerAccelerator false, and ⌥⌘/ and
      // ⌥⌘F must keep reaching the composer and terminal. About Zeros (app
      // menu) carries the version.
      {
        label: "Help",
        role: "help",
        submenu: [
          {
            label: "Keyboard Shortcuts",
            enabled: appCommandsEnabled,
            click: () => tellWindow("menu-help", { item: "shortcuts" }),
          },
          {
            label: "Send Feedback…",
            enabled: appCommandsEnabled,
            click: () => tellWindow("menu-help", { item: "feedback" }),
          },
          {
            label: "What's New",
            enabled: appCommandsEnabled,
            // A web page, so it needs no window.
            click: () => { void shell.openExternal(CHANGELOG_URL).catch(() => {}); },
          },
        ],
      },
    ];

    const menu = Menu.buildFromTemplate(keysPaused ? withoutKeys(template) : template);
    Menu.setApplicationMenu(menu);
  }
}

function closeWindowItem(): MenuItemConstructorOptions {
  const label = "Close Window", keys = menuKeys("close-window");
  // The role brings its own ⌘W when it is given no keys.
  return keys.accelerator ? { role: "close", label, ...keys } : { label, click: (_item, win) => win?.close() };
}

/** What a role with keys of its own is called while its keys are taken away. */
const KEYED_ROLES: Partial<Record<NonNullable<MenuItemConstructorOptions["role"]>, string>> = {
  hide: "Hide Zeros", hideOthers: "Hide Others", quit: "Quit Zeros", close: "Close Window", minimize: "Minimize",
  cut: "Cut", copy: "Copy", paste: "Paste", selectAll: "Select All", togglefullscreen: "Toggle Full Screen",
};

function withoutKeys(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.map(({ accelerator: _accelerator, ...item }) => {
    const label = item.role && KEYED_ROLES[item.role];
    if (label) return { label, enabled: false };
    return Array.isArray(item.submenu) ? { ...item, submenu: withoutKeys(item.submenu) } : item;
  });
}

function appZoomItems(): MenuItemConstructorOptions[] {
  const step = (direction: -1 | 0 | 1) => () => {
    const contents = getMainWindow()?.webContents;
    if (contents) setAppZoom(contents, app.getPath("userData"), stepAppZoom(contents.getZoomFactor(), direction));
  };
  return [
    { label: "Actual Size", accelerator: menuKeys("reset-zoom").accelerator, click: step(0) },
    { label: "Zoom In", accelerator: menuKeys("zoom-in").accelerator, click: step(1) },
    { label: "Zoom Out", accelerator: menuKeys("zoom-out").accelerator, click: step(-1) },
  ];
}
