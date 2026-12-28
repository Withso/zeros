import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { closePastPageQuestions, logChildProcessGone, logMainWindowLifecycle as attach, resetMainWindowLifecycleForTests, reviveMainWindow as revive } from "../main-window-lifecycle";

class Contents extends EventEmitter {
  crashed = false; destroyed = false;
  reload = vi.fn(() => { this.crashed = false; });
  isCrashed() { return this.crashed; }
  isDestroyed() { return this.destroyed; }
}
class Win extends EventEmitter {
  destroyed = false;
  webContents = new Contents();
  isDestroyed() { return this.destroyed; }
}
// EventEmitter's listener signature is wider than the Electron-shaped one the module declares.
type Shaped = Parameters<typeof attach>[0];
const logMainWindowLifecycle = (win: Win, origin: "launch" | "reopen", log: Parameters<typeof attach>[2]) =>
  attach(win as unknown as Shaped, origin, log);
const reviveMainWindow = (win: Win, log: Parameters<typeof revive>[1]) => revive(win as unknown as Shaped, log);
const recorder = () => {
  const lines: string[] = [];
  return { lines, log: { info: (line: string) => lines.push(`info ${line}`), warn: (line: string) => lines.push(`warn ${line}`) } };
};

beforeEach(() => resetMainWindowLifecycleForTests());

it("logs why the main window or its renderer went away, numbered so a reopen is told apart", () => {
  const { lines, log } = recorder();
  const first = new Win();
  logMainWindowLifecycle(first, "launch", log);
  first.emit("unresponsive"); first.emit("responsive");
  first.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 9 });
  first.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///Users/someone/secret/index.html", true);
  first.emit("close"); first.emit("closed"); first.webContents.emit("destroyed");
  const second = new Win();
  logMainWindowLifecycle(second, "reopen", log);
  expect(lines).toEqual([
    "info [main-window] #1 created (launch)",
    "warn [main-window] #1 unresponsive",
    "info [main-window] #1 responsive",
    "warn [main-window] #1 render-process-gone reason=oom exitCode=9",
    "warn [main-window] #1 did-fail-load code=-6 description=ERR_FILE_NOT_FOUND",
    "info [main-window] #1 close",
    "info [main-window] #1 closed",
    "info [main-window] #1 webContents destroyed",
    "info [main-window] #2 created (reopen)",
  ]);
});

it("never writes a URL or free text, and skips superseded and subframe loads", () => {
  const { lines, log } = recorder();
  const win = new Win();
  logMainWindowLifecycle(win, "launch", log);
  win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "http://localhost:5173/", true);
  win.webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://example.test/", false);
  win.webContents.emit("did-fail-load", {}, -2, "failed at /Users/someone/project", "file:///x", true);
  win.webContents.emit("render-process-gone", {}, { reason: "crashed /Users/someone", exitCode: "x" });
  expect(lines.slice(1)).toEqual([
    "warn [main-window] #1 did-fail-load code=-2 description=unknown",
    "warn [main-window] #1 render-process-gone reason=unknown exitCode=unknown",
  ]);
});

it("reloads a kept window whose renderer is gone instead of returning it blank, and leaves a live one alone", () => {
  const { lines, log } = recorder();
  const win = new Win();
  expect(reviveMainWindow(win, log)).toBe(win);
  expect(win.webContents.reload).not.toHaveBeenCalled();
  win.webContents.crashed = true;
  expect(reviveMainWindow(win, log)).toBe(win);
  expect(win.webContents.reload).toHaveBeenCalledOnce();
  win.destroyed = true; win.webContents.crashed = true;
  reviveMainWindow(win, log);
  expect(win.webContents.reload).toHaveBeenCalledOnce();
  expect(lines).toEqual(["warn [main-window] reloading after its renderer was gone"]);
});

it("logs a helper process that died by its type, service, reason and exit code only, and skips clean exits", () => {
  const { lines, log } = recorder();
  const app = new EventEmitter();
  logChildProcessGone(app as unknown as Parameters<typeof logChildProcessGone>[0], log);
  app.emit("child-process-gone", {}, { type: "GPU", reason: "crashed", exitCode: 139 });
  app.emit("child-process-gone", {}, { type: "Utility", reason: "killed", exitCode: 9, serviceName: "network.mojom.NetworkService", name: "Network Service" });
  app.emit("child-process-gone", {}, { type: "Utility", reason: "clean-exit", exitCode: 0, serviceName: "audio.mojom.AudioService" });
  app.emit("child-process-gone", {}, { type: "Sandbox helper", reason: "oom at /Users/someone", exitCode: "x", serviceName: "/Users/someone/tool" });
  app.emit("child-process-gone", {}, undefined);
  expect(lines).toEqual([
    "warn [child-process] gone type=GPU service=none reason=crashed exitCode=139",
    "warn [child-process] gone type=Utility service=network.mojom.NetworkService reason=killed exitCode=9",
    "warn [child-process] gone type=Sandbox-helper service=unknown reason=unknown exitCode=unknown",
    "warn [child-process] gone type=unknown service=none reason=unknown exitCode=unknown",
  ]);
});

describe("a page that asks to stay", () => {
  const ask = (win: Win) => {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    win.webContents.emit("will-prevent-unload", event);
    // Electron lets the page go when the event is prevented.
    return event.defaultPrevented ? "goes" : "stays";
  };
  const open = () => { const win = new Win(); closePastPageQuestions(win as unknown as Shaped); return win; };

  it("can't hold a closing window, whatever closes it and however many pages ask", () => {
    const win = open();
    win.emit("close");
    expect([ask(win), ask(win)]).toEqual(["goes", "goes"]);
  });

  it("is still asked while the window stays open", () => {
    const win = open(), other = open();
    expect(ask(win)).toBe("stays");
    other.emit("close");
    expect(ask(win)).toBe("stays");
  });
});

describe("the order of a quit", () => {
  const main = readFileSync("apps/desktop/electron/main.ts", "utf8");
  const quit = main.slice(main.indexOf('app.on("before-quit"'));

  it("asks about working agents before the engine stops, and opens no window after that", () => {
    expect(quit.indexOf("holdQuitForConfirm(event)")).toBeGreaterThan(0);
    expect(quit.indexOf("holdQuitForConfirm(event)")).toBeLessThan(quit.indexOf("shutdownSidecar()"));
    const reopen = main.slice(main.indexOf("const ensureMainWindow"), main.indexOf('createMainWindow("reopen")'));
    expect(reopen.includes("engineStopped")).toBe(true);
    expect(/engineStopped = true;\s+shutdownSidecar\(\)/.test(quit)).toBe(true);
  });

  it("lets every main window close past its pages", () => {
    const create = main.slice(main.indexOf("function createMainWindow"), main.indexOf("setupDeepLink();"));
    expect(create.includes("closePastPageQuestions(win)")).toBe(true);
  });
});
