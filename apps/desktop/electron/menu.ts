
import { app, BrowserWindow, dialog, Menu, type MenuItemConstructorOptions } from "electron";
import { setAppZoom, stepAppZoom } from "./app-zoom";
import { shortcutAccelerator } from "../shared/shortcut-keys";
import { shortcutById, type ShortcutId } from "../shared/shortcut-table";
import { channel } from "../src/engine/runtime";
import { fixtureWorkflowTarget, runDevWorkOSFixtureWorkflow } from "./dev-workos-fixture-workflow";
import { controlPlaneBaseUrl } from "./workos-desktop-account";
import { devToolsAccelerator, toggleDevTools } from "./devtools";
import { editHistoryItem } from "./edit-history";
import { emitEvent, getMainWindow } from "./ipc/events";
import { IS_DEV, IS_LOCAL_DEVELOPMENT } from "./runtime-mode";
import type { SideCommand } from "./side-key";
import {
  getUpdaterStatus,
  installStagedUpdate,
  subscribeUpdaterStatus,
  type UpdaterStatusSnapshot,
} from "./updater";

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

/** Commands the renderer runs for these items (menu-app-commands.ts). */
type MenuAppCommand = "settings" | SideCommand;

function appCommandItem(
  label: string,
  accelerator: string,
  command: MenuAppCommand,
  options: { windowOwnsKey?: boolean } = {},
): MenuItemConstructorOptions {
  return {
    label,
    accelerator,
    // The window owns this key (the Design canvas can bold text with it); the
    // menu only shows it. macOS ignores this option and sends the presses the
    // window's page doesn't see.
    ...(options.windowOwnsKey ? { registerAccelerator: false } : {}),
    click: () => emitEvent("menu-app-command", { command }),
  };
}

let menuInstalled = false;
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

  render();

  function render(): void {
    const fileSubmenu: MenuItemConstructorOptions[] = [
      {
        label: "Open Folder…",
        // macOS menu accelerators run before webContents: leave plain Cmd+O for
        // the renderer's open-in-default-app shortcut.
        accelerator: acceleratorOf("open-folder"),
        // The renderer's shared flow registers the folder as a project, not just an engine root.
        click: () => {
          emitEvent("menu-open-project", {});
        },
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
      { role: "close", label: "Close Window", accelerator: acceleratorOf("close-window") },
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
              emitEvent("menu-check-for-updates", {});
            },
          },
          { type: "separator" },
          appCommandItem("Settings…", acceleratorOf("open-settings"), "settings"),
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
        ],
      },

      // Target the main window and detach DevTools: the built-in role targets the
      // focused window (possibly DevTools itself), and docking squeezes the layout.
      // Packaged menus omit reload because it tears down renderer subscriptions;
      // main also suppresses Chromium's default shortcuts. Dev recovery is above.
      {
        label: "View",
        submenu: [
          appCommandItem("Toggle Sidebar", acceleratorOf("toggle-sidebar"), "toggle-sidebar", { windowOwnsKey: true }),
          appCommandItem("Toggle Right Panel", acceleratorOf("toggle-right-panel"), "toggle-right-panel", { windowOwnsKey: true }),
          appCommandItem("Toggle Sidebar and Right Panel", acceleratorOf("toggle-both-sides"), "toggle-both-sides", { windowOwnsKey: true }),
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
            click: () => emitEvent("menu-help", { item: "shortcuts" }),
          },
          {
            label: "Send Feedback…",
            click: () => emitEvent("menu-help", { item: "feedback" }),
          },
          {
            label: "What's New",
            click: () => emitEvent("menu-help", { item: "whats-new" }),
          },
        ],
      },
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
  }
}

const acceleratorOf = (id: ShortcutId) => shortcutAccelerator(shortcutById(id).keys[0]);

function appZoomItems(): MenuItemConstructorOptions[] {
  const step = (direction: -1 | 0 | 1) => () => {
    const contents = getMainWindow()?.webContents;
    if (contents) setAppZoom(contents, app.getPath("userData"), stepAppZoom(contents.getZoomFactor(), direction));
  };
  return [
    { label: "Actual Size", accelerator: acceleratorOf("reset-zoom"), click: step(0) },
    { label: "Zoom In", accelerator: acceleratorOf("zoom-in"), click: step(1) },
    { label: "Zoom Out", accelerator: acceleratorOf("zoom-out"), click: step(-1) },
  ];
}
