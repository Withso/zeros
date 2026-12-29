/** What the main window shows while its page is gone and the next try waits. It lies over the window as a view of its
 * own, with its own process and nothing of the app in it: no script, no preload, no file. Its two buttons are forms to
 * an address that leads nowhere; main reads which one and stops the navigation. */

import { WebContentsView, type BrowserWindow } from "electron";

const RELOAD = "zeros-window:reload";
const LOGS = "zeros-window:logs";
const REFRESH_MS = 2_000;

/** The colours are the app's bg1, fg1, fg3, border3, selected-bg and primary button (styles/zeros-tokens.css): its
 * stylesheet can't be used here. */
export function stoppedPageHtml(agentsRunning: boolean): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Zeros</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action zeros-window:">
<style>
:root{color-scheme:dark light;--bg:#141414;--fg:#ebebeb;--quiet:#888;--edge:#444;--hover:#2b2b2b;--fill:#ebebeb;--on-fill:#0d0d0d;--focus:#4489ff}
@media (prefers-color-scheme:light){:root{--bg:#fff;--fg:#2c2824;--quiet:#736d67;--edge:#ccc8c3;--hover:#e2e0dd;--fill:#2c2824;--on-fill:#fff;--focus:#2f6feb}}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;background:var(--bg);color:var(--fg);font:14px/20px "Geist Variable",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-user-select:none;user-select:none;cursor:default}
header{position:fixed;inset:0 0 auto;height:40px;-webkit-app-region:drag}
h1{margin:0;font:inherit;font-weight:500}
p{margin:4px 0 0;color:var(--quiet)}
main{text-align:center}
div{display:flex;justify-content:center;gap:8px;margin-top:20px}
form{margin:0}
button{box-sizing:border-box;border:1px solid var(--edge);border-radius:6px;padding:4px 6px;background:transparent;color:var(--fg);font:inherit;font-weight:500;font-size:13px;line-height:18px}
button:hover{background:var(--hover)}
form:first-child button{border-color:transparent;background:var(--fill);color:var(--on-fill)}
form:first-child button:hover{background:var(--fill);opacity:.9}
button:focus-visible{border-color:var(--focus);outline:1px solid var(--focus);outline-offset:-1px}
</style></head><body><header></header><main role="alert"><h1>This window stopped working</h1>${agentsRunning ? "<p>Your agents are still running.</p>" : ""}<div><form action="${RELOAD}"><button>Reload</button></form><form action="${LOGS}"><button>Show logs</button></form></div></main></body></html>`;
}

export interface StoppedPageHost {
  /** Known to be working right now; false when it isn't known. */
  agentsRunning(): boolean;
  reload(): void;
  showLogs(): void;
}

export function createStoppedPage(win: BrowserWindow, host: StoppedPageHost): { show(): void; hide(): void } {
  let view: WebContentsView | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let again: ReturnType<typeof setTimeout> | undefined;
  let agents = false;
  let loadedAt = 0;

  const fit = () => {
    const { width, height } = win.getContentBounds();
    view?.setBounds({ x: 0, y: 0, width, height });
  };
  const load = (contents: Electron.WebContents) => {
    clearTimeout(again);
    loadedAt = performance.now();
    agents = host.agentsRunning();
    void contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(stoppedPageHtml(agents))}`).catch(() => {});
  };

  const hide = () => {
    const shown = view;
    if (!shown) return;
    view = null;
    clearInterval(timer);
    clearTimeout(again);
    if (!win.isDestroyed()) {
      win.off("resize", fit);
      win.contentView.removeChildView(shown);
      if (win.isFocused() && !win.webContents.isDestroyed()) win.webContents.focus();
    }
    if (!shown.webContents.isDestroyed()) shown.webContents.close();
  };

  const show = () => {
    if (view || win.isDestroyed()) return;
    const next = new WebContentsView({
      webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, partition: "main-window-stopped" },
    });
    view = next;
    const contents = next.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event, url) => {
      event.preventDefault();
      // A form adds its empty "?" to the address.
      const action = url.replace(/\?$/, "");
      if (action === RELOAD) host.reload();
      else if (action === LOGS) host.showLogs();
    });
    contents.on("render-process-gone", () => {
      if (view !== next) return;
      // At once, but no faster than the refresh should it keep ending.
      clearTimeout(again);
      again = setTimeout(() => load(contents), Math.max(0, loadedAt + REFRESH_MS - performance.now()));
    });
    win.contentView.addChildView(next);
    win.on("resize", fit);
    fit();
    // Not the button itself: the first Tab gets there, and no ring shows before.
    if (win.isFocused()) contents.focus();
    load(contents);
    timer = setInterval(() => {
      // An agent's own bar may have been put on top meanwhile.
      if (win.contentView.children.at(-1) !== next) win.contentView.addChildView(next);
      if (host.agentsRunning() !== agents) load(contents);
    }, REFRESH_MS);
  };

  return { show, hide };
}
