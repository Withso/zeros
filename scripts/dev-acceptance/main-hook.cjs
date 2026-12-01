"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { app, BrowserWindow, shell } = require("electron");

const root = process.env.ZEROS_DEV_ACCEPTANCE_DIR;
const target = process.env.ZEROS_DEV_ACCEPTANCE_TARGET;
const slug = process.env.ZEROS_INSTANCE;
if (process.platform !== "darwin" || process.type !== "browser" || process.env.ZEROS_ISOLATE !== "1" ||
    !root || !/^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[a-f0-9]{12}$/.test(target) ||
    ![`preview-${target.split("/")[1]}-a`, `preview-${target.split("/")[1]}-b`].includes(slug))
  throw new Error("Invalid Dev acceptance launch");
const stat = fs.lstatSync(root);
if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) throw new Error("Invalid Dev acceptance directory");
const profile = path.join(root, slug);
for (const [key, subdir] of [["appData", "app-data"], ["cache", "cache"]]) {
  const isolated = path.join(profile, subdir);
  fs.mkdirSync(isolated, { recursive: true, mode: 0o700 });
  app.setPath(key, isolated);
}
app.setAppLogsPath(path.join(profile, "logs"));

app.setAsDefaultProtocolClient = () => false;
app.removeAsDefaultProtocolClient = () => false;
let authorization;
shell.openExternal = async raw => {
  const url = new URL(raw);
  if (url.origin !== "https://dev-app.zeros.build" || url.pathname !== `/p/${target}/auth/desktop` ||
      url.username || url.password || !/^zeros-dev\.[A-Za-z0-9_-]{43}$/.test(url.searchParams.get("state"))) {
    throw new Error("External navigation is disabled in the Dev acceptance run");
  }
  authorization = url.href;
};

function inspect(action, value) {
  const visible = element => element.getClientRects().length && !element.closest("[inert]");
  const controls = Array.from(document.querySelectorAll("button,[role=button],[role=treeitem],[role=menuitem],a")).filter(visible);
  const label = element => element.getAttribute("aria-label") || element.innerText?.trim();
  const find = name => controls.filter(el => label(el) === name);
  const editor = document.querySelector('[contenteditable="true"][aria-label="Message"]');
  switch (action) {
    case "click": {
      const matches = find(value);
      if (matches.length !== 1) return false;
      matches[0].click();
      return true;
    }
    case "present": return find(value).length === 1;
    case "open-workspace": {
      const label = `Open ${value.title}`;
      const rows = Array.from(document.querySelectorAll("[data-dashboard-workspace]")).filter(el =>
        visible(el) && (el.getAttribute("aria-label") === label ||
          Array.from(el.querySelectorAll("button")).some(button => button.getAttribute("aria-label") === label)) &&
          (!value.cloud || el.querySelector('[role="img"][aria-label^="Cloud"]')));
      if (rows.length !== 1) return null;
      rows[0].click();
      return rows[0].dataset.dashboardWorkspace;
    }
    case "new-chat": {
      const matches = find("New chat");
      if (matches.length !== 1) return false;
      matches[0].click();
      return true;
    }
    case "active-chat": {
      const active = Array.from(document.querySelectorAll('[data-chat-id][aria-selected="true"],[data-pane-session-bar][data-focused="true"]'))
        .filter(el => visible(el) && el.dataset.chatId);
      const ids = new Set(active.map(el => el.dataset.chatId));
      return ids.size === 1 ? active[0].dataset.chatId : null;
    }
    case "open-chat": {
      const matches = Array.from(document.querySelectorAll("[data-chat-tab],[data-session-row]"))
        .filter(el => visible(el) && (el.dataset.chatId ?? el.dataset.sessionRow) === value);
      if (matches.length !== 1) return false;
      matches[0].click();
      return true;
    }
    case "focus": {
      if (!editor || !visible(editor) || editor.textContent.trim()) return false;
      editor.focus();
      return document.activeElement === editor;
    }
    case "reply": return Array.from(document.querySelectorAll("[data-agent-message] p, [data-agent-message] code"))
      .some(el => visible(el) && el.textContent.trim() === value);
    default: return false;
  }
}

async function command({ action, value }) {
  const origin = `http://localhost:${process.env.ZEROS_VITE_PORT}`;
  const win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith(`${origin}/`));
  if (!win) return null;
  const contents = win.webContents;
  const dom = (name, input) => contents.executeJavaScript(`(${inspect})(${JSON.stringify(name)}, ${JSON.stringify(input ?? null)})`);
  switch (action) {
    case "identity": return { slug, profile: app.getPath("userData"), sessionData: app.getPath("sessionData"),
      port: process.env.ZEROS_VITE_PORT, engine: process.env.ZEROS_ENGINE_BASE_PORT };
    case "authorize": return authorization ?? null;
    case "callback": {
      if (!authorization) return false;
      const url = new URL(value);
      const params = new URLSearchParams(url.hash.slice(1) || url.search.slice(1));
      if (url.protocol !== "zeros-dev:" || url.host !== "auth" || url.pathname !== "/callback" ||
          params.get("state") !== new URL(authorization).searchParams.get("state") || !params.get("code")) return false;
      authorization = undefined;
      app.emit("open-url", { preventDefault() {} }, url.href);
      return true;
    }
    case "click":
    case "present":
    case "open-workspace":
    case "new-chat":
    case "active-chat":
    case "open-chat":
    case "reply": return dom(action, value);
    case "send":
      if (!await dom("focus")) return false;
      await contents.insertText(value);
      return dom("click", "Send message");
    case "reload": {
      const loaded = new Promise(resolve => {
        const done = () => { clearTimeout(timer); resolve(true); };
        const timer = setTimeout(() => { contents.off("did-finish-load", done); resolve(false); }, 4500);
        contents.once("did-finish-load", done);
      });
      contents.reload();
      return loaded;
    }
    default: return false;
  }
}

const server = net.createServer(socket => {
  socket.setTimeout(6000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  let payload = "";
  socket.on("data", chunk => {
    payload += chunk.toString("utf8");
    if (payload.length > 16_384) { socket.destroy(); return; }
    if (!payload.endsWith("\n")) return;
    socket.pause();
    void Promise.resolve().then(() => command(JSON.parse(payload))).then(
      result => socket.end(JSON.stringify(result ?? null)),
      () => socket.end("null"),
    );
  });
});
server.on("error", () => app.exit(1));
server.listen(path.join(root, `${slug.at(-1)}.sock`));
app.on("will-quit", () => server.close());
