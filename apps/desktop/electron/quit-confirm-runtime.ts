import { app, dialog, type IpcMainInvokeEvent, type WebContents } from "electron";
import { getAppSetting, setAppSetting } from "./ipc/commands/app";
import { getMainWindow } from "./ipc/events";
import { setCommand } from "./ipc/router";
import {
  installQuitConfirmHost,
  isAskingBeforeQuit,
  quitConfirmDetail,
  quitEngineDetail,
  reportWorkingAgents,
  setAskingBeforeQuit,
} from "./quit-confirm";

const PREFERENCE_KEY = "askBeforeQuitWhileAgentsWork";
const ENGINE_KEY = "engineAfterQuit";

/** Install after app readiness. Only the app window's main frame reports a
 * count; no prompt text, paths or chat IDs cross IPC. */
export function installQuitConfirm(stopEngine?: () => Promise<void>): void {
  installQuitConfirmHost({
    ...(stopEngine ? { engine: {
      remembered: () => {
        const choice = getAppSetting(ENGINE_KEY);
        return choice === "stop" || choice === "keep" ? choice : null;
      },
      remember: choice => setAppSetting(ENGINE_KEY, choice),
      stop: stopEngine,
    } } : {}),
    async ask(working, stopFailed = false) {
      const win = getMainWindow();
      const buttons = stopEngine ? ["Keep Running", "Stop and Quit", "Cancel"] : ["Quit", "Cancel"];
      const options = {
        type: "warning" as const,
        message: "Quit Zeros?",
        detail: stopEngine ? quitEngineDetail(working, stopFailed) : quitConfirmDetail(working),
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        checkboxLabel: "Don't ask again",
      };
      const answer = (result: Electron.MessageBoxReturnValue) => ({
        quit: result.response !== options.cancelId, dontAskAgain: result.checkboxChecked,
        ...(stopEngine ? { stopEngine: result.response === 1 } : {}),
      });
      if (!win) return answer(await dialog.showMessageBox(options));
      if (win.isMinimized()) win.restore();
      win.show();
      // A sheet keeps the app menu live, so a second Cmd-Q still reaches before-quit.
      return answer(await dialog.showMessageBox(win, options));
    },
    quit: () => app.quit(),
    saveAsking: (enabled) => setAppSetting(PREFERENCE_KEY, enabled ? "" : "false"),
  }, getAppSetting(PREFERENCE_KEY) !== "false");

  const watched = new WeakSet<WebContents>();
  const requireMainFrame = (event: IpcMainInvokeEvent) => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
      throw new Error("Quit confirm requires the app window.");
    const contents = win.webContents;
    if (watched.has(contents)) return;
    watched.add(contents);
    const clear = () => reportWorkingAgents(0);
    contents.once("destroyed", clear);
    contents.on("render-process-gone", clear);
    contents.on("did-start-navigation", (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) clear();
    });
  };
  setCommand("quit_confirm_report", (args, event) => {
    requireMainFrame(event);
    if (typeof args.working !== "number") throw new Error("Invalid quit confirm report.");
    reportWorkingAgents(args.working);
  });
  setCommand("quit_confirm_get", (_args, event) => {
    requireMainFrame(event);
    return { enabled: isAskingBeforeQuit() };
  });
  setCommand("quit_confirm_set", (args, event) => {
    requireMainFrame(event);
    if (typeof args.enabled !== "boolean") throw new Error("Invalid quit confirm preference.");
    setAskingBeforeQuit(args.enabled);
    return { enabled: isAskingBeforeQuit() };
  });
}
