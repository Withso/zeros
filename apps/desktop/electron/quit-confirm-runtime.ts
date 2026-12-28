import { app, dialog, type IpcMainInvokeEvent, type WebContents } from "electron";
import { getAppSetting, setAppSetting } from "./ipc/commands/app";
import { getMainWindow } from "./ipc/events";
import { setCommand } from "./ipc/router";
import {
  forgetWorkingAgents,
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
 * count; no prompt text, paths or chat IDs cross IPC. While that window is
 * gone, `engineAgents` counts instead. */
export function installQuitConfirm(stopEngine?: () => Promise<void>, engineAgents?: () => number): void {
  const remembered = () => {
    const choice = getAppSetting(ENGINE_KEY);
    return choice === "stop" || choice === "keep" ? choice : null;
  };
  const preference = () => ({
    enabled: isAskingBeforeQuit(),
    ...(stopEngine && { engine: remembered() ?? "ask" }),
  });
  installQuitConfirmHost({
    ...(engineAgents && { engineAgents }),
    ...(stopEngine ? { engine: {
      remembered,
      remember: choice => setAppSetting(ENGINE_KEY, choice),
      stop: stopEngine,
    } } : {}),
    async ask(working, stopFailed = false) {
      const win = getMainWindow();
      const buttons = !stopEngine ? ["Quit", "Cancel"] : stopFailed
        ? ["Try Again", "Keep in Background", "Cancel"]
        : ["Keep in Background", "Quit Completely", "Cancel"];
      const options = {
        type: "warning" as const,
        message: stopFailed ? "Zeros is still running" : "Quit Zeros?",
        detail: stopEngine ? quitEngineDetail(working, stopFailed) : quitConfirmDetail(working),
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        ...(!stopFailed && { checkboxLabel: "Don't ask again" }),
      };
      const answer = (result: Electron.MessageBoxReturnValue) => ({
        quit: result.response !== options.cancelId, dontAskAgain: !stopFailed && result.checkboxChecked,
        ...(stopEngine ? { stopEngine: result.response === (stopFailed ? 0 : 1) } : {}),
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
    contents.once("destroyed", forgetWorkingAgents);
    contents.on("render-process-gone", forgetWorkingAgents);
    contents.on("did-start-navigation", (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) forgetWorkingAgents();
    });
  };
  setCommand("quit_confirm_report", (args, event) => {
    requireMainFrame(event);
    if (typeof args.working !== "number") throw new Error("Invalid quit confirm report.");
    reportWorkingAgents(args.working);
  });
  setCommand("quit_confirm_get", (_args, event) => {
    requireMainFrame(event);
    return preference();
  });
  setCommand("quit_confirm_set", (args, event) => {
    requireMainFrame(event);
    if (stopEngine && (args.engine === "ask" || args.engine === "keep" || args.engine === "stop")) {
      setAppSetting(ENGINE_KEY, args.engine === "ask" ? "" : args.engine);
      setAskingBeforeQuit(args.engine === "ask");
    } else {
      if (typeof args.enabled !== "boolean" || "engine" in args) throw new Error("Invalid quit confirm preference.");
      setAskingBeforeQuit(args.enabled);
    }
    return preference();
  });
}
