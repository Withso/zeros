import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoLinkedProfileEntries } from "./transcript-profile-guard.mjs";

const FLAG = "--zeros-transcript-paint-benchmark";
const STORAGE_KEY = "zeros:ui-state:v1";
const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function cacheManifest(root) {
  assertNoLinkedProfileEntries(root);
  const entries = [];
  async function visit(directory, prefix = "") {
    const children = await fs.readdir(directory, { withFileTypes: true });
    for (const child of children) {
      const relative = path.posix.join(prefix, child.name);
      const fullPath = path.join(directory, child.name);
      if (child.isDirectory()) {
        entries.push([relative, "directory"]);
        await visit(fullPath, relative);
      } else {
        const bytes = await fs.readFile(fullPath);
        entries.push([relative, createHash("sha256").update(bytes).digest("hex")]);
      }
    }
  }
  await visit(root);
  return entries.sort(([left], [right]) => left.localeCompare(right));
}

function runElectron(executable, appPath, environment, benchmarkMode) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [appPath, "--headless", ...(benchmarkMode ? [FLAG] : [])], {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGTERM"), 45_000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-20_000); });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-4_000); });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(new Error(`Could not start repository Electron: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      const resultLine = stdout.split(/\r?\n/).find((line) => line.startsWith("ISOLATION_RESULT:"));
      if (code !== 0 || !resultLine) {
        const safeError = stderr.replaceAll(environment.ISOLATION_ROOT, "[fixture]").trim().split(/\r?\n/).slice(-4).join(" | ");
        reject(new Error(`Electron ${environment.ISOLATION_MODE} exited ${code ?? "without a status"}${safeError ? `: ${safeError}` : ""}`));
        return;
      }
      try {
        resolve(JSON.parse(resultLine.slice("ISOLATION_RESULT:".length)));
      } catch {
        reject(new Error(`Electron ${environment.ISOLATION_MODE} returned an invalid result`));
      }
    });
  });
}

async function main() {
  const electronExecutable = require("electron");
  if (typeof electronExecutable !== "string") throw new Error("Repository Electron executable is unavailable");
  const executable = await fs.realpath(electronExecutable);
  const relativeExecutable = path.relative(path.join(repoRoot, "node_modules"), executable);
  if (relativeExecutable === ".." || relativeExecutable.startsWith(`..${path.sep}`) || path.isAbsolute(relativeExecutable)) {
    throw new Error("Refusing to run Electron outside this checkout's node_modules");
  }

  const isolationRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-paint-isolation-"));
  const home = path.join(isolationRoot, "home");
  const fixtureRoot = path.join(isolationRoot, "fixture");
  const cacheRoot = path.join(isolationRoot, "channel-cache");
  const channelProfile = path.join(cacheRoot, "channel-renderer");
  const appPath = path.join(isolationRoot, "synthetic-electron-app");
  const userData = path.join(isolationRoot, "channel-user-data");
  const profileHelper = path.join(repoRoot, "apps/desktop/electron/transcript-paint-benchmark-profile.cjs");
  let server;

  try {
    await Promise.all([
      fs.mkdir(home, { recursive: true }),
      fs.mkdir(fixtureRoot, { recursive: true }),
      fs.mkdir(path.join(fixtureRoot, "electron"), { recursive: true }),
      fs.mkdir(channelProfile, { recursive: true }),
      fs.mkdir(appPath, { recursive: true }),
      fs.mkdir(userData, { recursive: true }),
    ]);
    const mainPath = path.join(appPath, "main.cjs");
    const appSource = `
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const { bindTranscriptPaintBenchmarkProfile } = require(${JSON.stringify(profileHelper)});
const mode = process.env.ISOLATION_MODE;
const selection = process.env.ISOLATION_SELECTION;
app.setName("Zeros Isolation Fixture");
app.setPath("cache", process.env.ISOLATION_CHANNEL_CACHE);
if (mode === "channel-seed" || mode === "channel-read") {
  app.setPath("userData", process.env.ISOLATION_CHANNEL_USER_DATA);
  app.setPath("sessionData", process.env.ISOLATION_CHANNEL_PROFILE);
} else {
  const bound = bindTranscriptPaintBenchmarkProfile({
    app,
    dataRoot: process.env.ZEROS_DATA_DIR,
    rendererProfile: path.join(process.env.ZEROS_DATA_DIR, "electron"),
    userDataDir: process.env.ZEROS_DATA_DIR,
  });
  if (!bound || app.getPath("sessionData") !== path.join(process.env.ZEROS_DATA_DIR, "electron")) {
    throw new Error("fixture Chromium sessionData was not bound");
  }
}
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await window.loadURL(process.env.ISOLATION_ORIGIN);
  const key = ${JSON.stringify(STORAGE_KEY)};
  if (mode.endsWith("seed")) {
    await window.webContents.executeJavaScript("localStorage.setItem(" + JSON.stringify(key) + ", " + JSON.stringify(selection) + "); true");
    await window.webContents.session.flushStorageData();
    console.log("ISOLATION_RESULT:" + JSON.stringify({ mode, selection }));
  } else {
    const value = await window.webContents.executeJavaScript("localStorage.getItem(" + JSON.stringify(key) + ")");
    await window.webContents.session.flushStorageData();
    console.log("ISOLATION_RESULT:" + JSON.stringify({ mode, selection: value }));
  }
  window.destroy();
  app.exit(0);
}).catch((error) => {
  console.error("Isolation fixture failed: " + error.message);
  app.exit(1);
});
`;
    await fs.writeFile(mainPath, appSource, { mode: 0o600 });
    await fs.writeFile(path.join(appPath, "package.json"), JSON.stringify({ name: "zeros-isolation-fixture", version: "1.0.0", main: "main.cjs" }), { mode: 0o600 });

    server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><meta charset=utf-8><title>Isolation fixture</title>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Local fixture server did not bind");

    const sharedEnvironment = {
      ...process.env,
      HOME: home,
      XDG_CACHE_HOME: cacheRoot,
      XDG_DATA_HOME: userData,
      ISOLATION_ROOT: isolationRoot,
      ISOLATION_CHANNEL_CACHE: cacheRoot,
      ISOLATION_CHANNEL_PROFILE: channelProfile,
      ISOLATION_CHANNEL_USER_DATA: userData,
      ISOLATION_ORIGIN: `http://127.0.0.1:${address.port}/`,
      ISOLATION_FIXTURE_ROOT: fixtureRoot,
      ZEROS_DATA_DIR: fixtureRoot,
    };
    const channelSelection = JSON.stringify({
      activePage: "workspace",
      activeChatId: "channel-chat",
      lastWorkspaceFolder: "/channel/workspace",
      activeChatByFolder: { "/channel/workspace": "channel-chat" },
    });
    const fixtureSelection = JSON.stringify({
      activePage: "workspace",
      activeChatId: "fixture-chat",
      lastWorkspaceFolder: "/fixture/workspace",
      activeChatByFolder: { "/fixture/workspace": "fixture-chat" },
    });

    await runElectron(executable, appPath, { ...sharedEnvironment, ISOLATION_MODE: "channel-seed", ISOLATION_SELECTION: channelSelection }, false);
    const channelRead = await runElectron(executable, appPath, { ...sharedEnvironment, ISOLATION_MODE: "channel-read", ISOLATION_SELECTION: channelSelection }, false);
    if (JSON.stringify(JSON.parse(channelRead.selection)) !== JSON.stringify(JSON.parse(channelSelection))) {
      throw new Error("channel cache did not retain its synthetic selection");
    }
    await runElectron(executable, appPath, { ...sharedEnvironment, ISOLATION_MODE: "fixture-seed", ISOLATION_SELECTION: fixtureSelection }, true);

    const channelBefore = await cacheManifest(cacheRoot);
    const fixtureRead = await runElectron(executable, appPath, { ...sharedEnvironment, ISOLATION_MODE: "fixture-read", ISOLATION_SELECTION: fixtureSelection }, true);
    const channelAfter = await cacheManifest(cacheRoot);
    if (JSON.stringify(JSON.parse(fixtureRead.selection)) !== JSON.stringify(JSON.parse(fixtureSelection))) {
      throw new Error("benchmark session did not read the fixture selection");
    }
    if (JSON.stringify(channelAfter) !== JSON.stringify(channelBefore)) {
      throw new Error("channel cache file manifest changed during fixture benchmark session");
    }

    console.log(`[isolation] PASS real Electron/Chromium; fixture selection read; channel manifest byte-identical (${channelAfter.length} entries); all profiles disposable`);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(isolationRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`[isolation] FAIL ${error.message}`);
  process.exitCode = 1;
});
