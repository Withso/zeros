import { dialog, type BrowserWindow, type OpenDialogOptions } from "electron";
import { getMainWindow } from "./events";

const SHEET_WAIT_MS = 1_000;
const SHEET_POLL_MS = 50;

/** The window a sheet can hang on: one that was just opened or restored isn't on screen at once. */
async function windowForSheet(): Promise<BrowserWindow | null> {
  for (let waited = 0; ; waited += SHEET_POLL_MS) {
    const win = getMainWindow();
    if (win?.isVisible() && !win.isMinimized()) return win;
    if (!win || waited >= SHEET_WAIT_MS) return null;
    await new Promise((resolve) => setTimeout(resolve, SHEET_POLL_MS));
  }
}

let openPicker: { on: BrowserWindow | null } | null = null;

/** The system's folder picker, a sheet on the main window or else a dialog of its own. One at a time: the menu item
 * chosen again while it is open brings the window forward. Null when it is cancelled. */
export async function pickFolder(): Promise<string | null> {
  if (openPicker && !openPicker.on?.isDestroyed()) {
    getMainWindow()?.focus();
    return null;
  }
  const mine: typeof openPicker = { on: null };
  openPicker = mine;
  try {
    const options: OpenDialogOptions = { properties: ["openDirectory"], title: "Open Folder" };
    mine.on = await windowForSheet();
    const { canceled, filePaths } = await (mine.on ? dialog.showOpenDialog(mine.on, options) : dialog.showOpenDialog(options));
    return canceled ? null : filePaths[0] ?? null;
  } finally {
    if (openPicker === mine) openPicker = null;
  }
}
