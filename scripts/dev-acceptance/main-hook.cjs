"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { app, BrowserWindow, shell } = require("electron");
const inspect = require("./renderer-probe.cjs");
const { observeTurn, probe } = require("./renderer-runtime.cjs");
const fixtureAction = require("./renderer-fixture.cjs");
const { p0Probe, confirmReadCycle, requestChatWrites } = require("./renderer-p0.cjs");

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
let fixtureUntil = 0;
let fixtureUrl;
function fixtureLogin(url) {
  const params = url.searchParams;
  const callback = params.get("redirect_uri");
  return url.origin === "https://github.com" && url.pathname === "/login/oauth/authorize" &&
    !url.username && !url.password && !url.hash &&
    [...params.keys()].length === new Set(params.keys()).size &&
    [...params.keys()].every(key => ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "prompt"].includes(key)) &&
    /^[a-zA-Z0-9_-]{6,100}$/.test(params.get("client_id") ?? "") &&
    ["https://dev-api.zeros.build/v1/github/oauth/callback", `https://dev-api.zeros.build/p/${target}/v1/github/oauth/callback`].includes(callback) &&
    /^[a-zA-Z0-9_.-]{32,2048}$/.test(params.get("state") ?? "") &&
    /^[A-Za-z0-9_-]{43}$/.test(params.get("code_challenge") ?? "") &&
    params.get("code_challenge_method") === "S256";
}
shell.openExternal = async raw => {
  const url = new URL(raw);
  if (fixtureUntil > Date.now() && !fixtureUrl && fixtureLogin(url)) {
    fixtureUrl = url.href;
    return;
  }
  if (url.origin !== "https://dev-app.zeros.build" || url.pathname !== `/p/${target}/auth/desktop` ||
      url.username || url.password || !/^zeros-dev\.[A-Za-z0-9_-]{43}$/.test(url.searchParams.get("state"))) {
    throw new Error("External navigation is disabled in the Dev acceptance run");
  }
  authorization = url.href;
};

async function command({ action, value }) {
  const origin = `http://localhost:${process.env.ZEROS_VITE_PORT}`;
  const win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith(`${origin}/`));
  if (!win) return null;
  const contents = win.webContents;
  const dom = (name, input) => contents.executeJavaScript(`(${inspect})(${JSON.stringify(name)}, ${JSON.stringify(input ?? null)})`);
  switch (action) {
    case "identity": return { slug, profile: app.getPath("userData"), sessionData: app.getPath("sessionData"),
      port: process.env.ZEROS_VITE_PORT, engine: process.env.ZEROS_ENGINE_BASE_PORT };
    case "arm-fixture-github":
      if (!slug.endsWith("-a")) return false;
      fixtureUrl = undefined;
      fixtureUntil = Date.now() + 90000;
      return true;
    case "fixture-github": {
      if (!fixtureUrl) return null;
      const value = fixtureUntil > Date.now() ? fixtureUrl : null;
      fixtureUntil = 0;
      fixtureUrl = undefined;
      return value;
    }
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
    case "model-menu":
    case "pick-model":
    case "select-organization":
    case "open-workspace":
    case "new-chat":
    case "active-chat":
    case "open-chat":
    case "reply": return dom(action, value);
    case "account":
    case "pro-grant":
    case "create-organization":
    case "organization":
    case "invite":
    case "workspace":
    case "model-selected":
    case "arm-turn":
    case "turn-result":
    case "disarm-turn":
      return contents.executeJavaScript(`(${probe})(${JSON.stringify(action)}, ${JSON.stringify(value ?? null)}, ${observeTurn})`);
    case "p0-arm":
    case "p0-edit":
    case "p0-reread":
    case "p0-snapshot":
    case "p0-stop":
    case "p0-write-start":
    case "p0-write-read":
      return contents.executeJavaScript(`(${p0Probe})(${JSON.stringify(action)}, ${JSON.stringify(value ?? null)}, ${confirmReadCycle}, ${requestChatWrites})`);
    case "file-edit":
    case "terminal":
    case "commit":
    case "push":
    case "pr-open":
    case "pr-close":
      return contents.executeJavaScript(`(${fixtureAction})(${JSON.stringify(action)}, ${JSON.stringify(value)})`);
    case "fill":
      if (!await dom("focus-input", value.field)) return false;
      await contents.insertText(value.text);
      return value.field !== "invite" || dom("invite-filled", value.text);
    case "open-invite-dialog":
      // Open the native dialog with a stand-in. Only the subsequent UI input receives the issued code.
      app.emit("open-url", { preventDefault() {} }, "zeros-dev://invite?token=acceptance-dialog-placeholder");
      return true;
    case "send":
      if (await dom("active-chat") !== value.chatId) return false;
      if (!await dom("focus")) return false;
      await contents.insertText(value.prompt);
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
  socket.setTimeout(150_000, () => socket.destroy());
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
