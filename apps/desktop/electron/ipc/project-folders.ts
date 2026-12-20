import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { stat } from "node:fs/promises";
import path from "node:path";
import { getMainWindow } from "./events";

/** recent-projects-v1 keeps at most this many folders. */
const MAX_FOLDERS = 12;

function requireMainRenderer(event: IpcMainInvokeEvent): void {
  const contents = getMainWindow()?.webContents;
  if (
    !contents ||
    event.sender !== contents ||
    event.senderFrame !== contents.mainFrame
  ) {
    throw new Error("Project folders require the main renderer");
  }
}

async function isFolder(candidate: unknown): Promise<boolean> {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return false;
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

/** Folder checks for adding a project: a dropped item's path and the recent
 *  folders still on disk. Answers only whether a path is a folder; reading and
 *  registering it stays with the ordinary inspect and add steps. */
export function registerProjectFolderIpc(): void {
  ipcMain.handle("zeros:dropped-folder", async (event, input: unknown) => {
    requireMainRenderer(event);
    return (await isFolder(input)) ? (input as string) : null;
  });
  ipcMain.handle("zeros:existing-folders", async (event, input: unknown) => {
    requireMainRenderer(event);
    if (!Array.isArray(input)) return [];
    const candidates = input.slice(0, MAX_FOLDERS);
    const present = await Promise.all(candidates.map(isFolder));
    return candidates.filter((_, index) => present[index]) as string[];
  });
}
