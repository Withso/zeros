import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { checkoutIdentity, localEnvironment, pickLocalPorts } from "./electron-local.mjs";
import { DevelopmentProcesses, waitForHttp } from "./dev-environment/processes.mjs";
import { systemEnvironment } from "./dev-environment/state.mjs";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const mac = process.platform === "darwin";

export function createHistoryProfile() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-history-"));
  // Installed runtimes can have read-only directories. Change only directories in this disposable home.
  function prepare(dir) {
    const stats = lstatSync(dir, { throwIfNoEntry: false });
    if (!stats?.isDirectory() || stats.uid !== process.getuid()) return;
    if ((stats.mode & 0o700) !== 0o700) chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) prepare(join(dir, entry.name));
    }
  }
  return {
    home,
    dispose() {
      prepare(home);
      rmSync(home, { recursive: true, force: true, maxRetries: 2 });
    },
  };
}

function currentWriter(data) {
  const { mode, pid, bootId } = JSON.parse(readFileSync(join(data, "engine-owner.lock"), "utf8"));
  assert.equal(mode, "sidecar");
  assert.ok(Number.isInteger(pid) && pid > 1 && typeof bootId === "string" && bootId);
  process.kill(pid, 0);
  return { pid, bootId };
}

async function waitForExit({ pid }) {
  for (let i = 0; i < 150; i++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") return; throw error; }
    await delay(100);
  }
  throw new Error("The Local writer survived app quit");
}

async function openWindow(page, env) {
  await page.waitForURL(env.ELECTRON_RENDERER_URL + "/**", { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.waitForFunction(async () => {
    const { isLocalDevelopment } = await import("/apps/desktop/src/renderer/platform/runtime.ts");
    const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
    return isLocalDevelopment() && getActiveBridge()?.status === "connected";
  }, undefined, { polling: 250, timeout: 60_000 });
  return page;
}

async function registerWorkspace(repo) {
  const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
  const api = await import("/apps/desktop/src/renderer/platform/bridge/workspace-bridge.ts");
  const bridge = getActiveBridge();
  const project = { repoRoot: repo, repoSlug: "history-fixture" };
  await api.bridgeProjectUpsert(bridge, { ...project, name: "History fixture" });
  const workspace = await api.bridgeWorkspaceCreate(bridge, {
    ...project, baseBranch: "main", placement: "local", runRepoScripts: false, allowAutoSetup: false,
  });
  return workspace.path;
}

async function histories({ folder, ids }) {
  const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
  const api = await import("/apps/desktop/src/renderer/platform/bridge/workspace-bridge.ts");
  const { windowMessagesSnapshot } = await import("/apps/desktop/src/renderer/features/agent/agent-history-client.ts");
  const bridge = getActiveBridge();
  const create = !ids;
  if (create) {
    const { newChatId } = await import("/apps/desktop/src/renderer/state/chat-id.ts");
    const { threadToRow } = await import("/apps/desktop/src/renderer/state/chat-row-wire.ts");
    const chats = [1, 2].map(() => threadToRow({
      id: newChatId(folder), folder, title: "History fixture", createdAt: Date.now(), updatedAt: Date.now(),
      agentId: null, agentName: null, model: null, permissionMode: "auto", effort: "high",
    }));
    ids = chats.map(chat => chat.id);
    for (const chat of chats) await api.bridgeChatUpsert(bridge, chat);
  }
  const list = await api.bridgeChatSnapshot(bridge);
  const scopes = ids.map(id => {
    if (!list.chats.some(c => c.id === id && c.folder === folder)) throw new Error("Missing chat");
    const authority = bridge.transcriptAccess(id).authority;
    const scope = authority !== "legacy" && authority.scope();
    if (scope?.placement !== "local" || scope.owner !== "personal" || scope.chatId !== id)
      throw new Error("Missing authenticated Local membership");
    return scope;
  });
  if (create) {
    for (const [index, chatId] of ids.entries()) {
      const messages = [1, 2].map(n => {
        const id = `fixture-${index}-${n}`;
        const payload = { id, createdAt: n, kind: "text", role: "user", text: id };
        return { msgId: id, kind: payload.kind, createdAt: n, payload: JSON.stringify(payload) };
      });
      await api.workspaceOp(bridge, "messages.import", { chatId, messages });
    }
  }
  const pages = await Promise.all([0, 1, 0].map(i => windowMessagesSnapshot(ids[i], 1)));
  const older = await windowMessagesSnapshot(ids[0], 2, 2);
  return { ids, scopes, pages: [...pages, older].map(page => page.messages.map(m => m.id)) };
}

async function exercise(home, services) {
  const { _electron } = await import("@playwright/test");
  const { default: executablePath } = await import("electron");
  const identity = checkoutIdentity(home);
  const environment = systemEnvironment();
  delete environment.SSH_AUTH_SOCK;
  const env = localEnvironment({
    identity, ...await pickLocalPorts(identity.slug),
    environment: {
      ...environment, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
      XDG_DATA_HOME: join(home, "data"), ...(process.env.XAUTHORITY && { XAUTHORITY: process.env.XAUTHORITY }),
      ZEROS_ISOLATE: "1", ZEROS_NO_ENGINE_HMR: "1", ZEROS_NO_MAIN_HMR: "1", ZEROS_DEVTOOLS: "0",
    },
  });
  env.ZEROS_DATA_DIR = join(home, "session");
  mkdirSync(env.ZEROS_DATA_DIR, { mode: 0o700 });
  const { signal } = services.controller;
  const repo = join(home, "project");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, {
    cwd: repo, env: { HOME: home, PATH: env.PATH, GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe",
  });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Seed", "--allow-empty");
  services.start("Vite", "pnpm", ["dev"], { cwd, env });
  await waitForHttp(env.ELECTRON_RENDERER_URL, { signal });
  let previousPage, folder, writer;
  const verify = async page => {
    const result = await page.evaluate(histories, { folder, ids: previousPage?.ids });
    assert.deepEqual(result.pages, [["fixture-0-2"], ["fixture-1-2"], ["fixture-0-2"], ["fixture-0-1"]]);
    assert.notEqual(result.ids[0], result.ids[1]);
    assert.equal(result.scopes[0].workspaceId, result.scopes[1].workspaceId);
    if (previousPage) {
      for (const [i, scope] of result.scopes.entries()) {
        const { accessRevision, ...membership } = scope;
        const { accessRevision: previous, ...prior } = previousPage.scopes[i];
        assert.deepEqual(membership, prior);
        assert.notEqual(accessRevision, previous, "Each new connection must acquire its own read authority");
      }
    }
    previousPage = result;
  };

  for (const relaunch of [false, true]) {
    signal.throwIfAborted();
    const app = await _electron.launch({
      cwd, env, executablePath, args: [mac ? "--use-mock-keychain" : "--disable-gpu", "."], timeout: 90_000,
    });
    let closing;
    const close = () => (closing ??= app.close());
    const abort = () => { void close().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      const profile = await app.evaluate(({ app }) => app.getPath("userData"));
      assert.ok(realpathSync(profile).startsWith(home + "/"));
      const page = await openWindow(await app.firstWindow({ timeout: 60_000 }), env);
      if (!relaunch) folder = await page.evaluate(registerWorkspace, repo);
      assert.ok(folder !== repo && realpathSync(folder).startsWith(home + "/"));
      await verify(page);
      const owner = currentWriter(env.ZEROS_DATA_DIR);
      if (relaunch) assert.notEqual(owner.bootId, writer.bootId);
      writer = owner;
      if (!relaunch) {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
        await verify(await openWindow(page, env));
        if (mac) {
          const closed = page.waitForEvent("close", { timeout: 15_000 });
          await Promise.all([closed, page.close({ runBeforeUnload: true })]);
          assert.deepEqual(currentWriter(env.ZEROS_DATA_DIR), owner);
          const [next] = await Promise.all([
            app.waitForEvent("window", { timeout: 45_000 }), app.evaluate(({ app }) => { app.emit("activate"); }),
          ]);
          await verify(await openWindow(next, env));
        }
        assert.deepEqual(currentWriter(env.ZEROS_DATA_DIR), owner);
      }
    } finally {
      signal.removeEventListener("abort", abort);
      await close();
    }
    await waitForExit(writer);
  }
  assert.equal(git("status", "--porcelain").length, 0);
}

async function smoke() {
  if (!mac && process.platform !== "linux") throw new Error("This check needs a Mac or Linux desktop.");
  const profile = createHistoryProfile();
  const services = new DevelopmentProcesses();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const abort = () => services.controller.abort(new Error("Local history check interrupted"));
  for (const name of signals) process.on(name, abort);
  try {
    await exercise(profile.home, services);
    services.controller.signal.throwIfAborted();
  } finally {
    for (const name of signals) process.off(name, abort);
    await services.stop();
    profile.dispose();
  }
  console.log(`Verified two Local chats on ${process.platform} through paging, reload, ${mac ? "window close and reopen, " : ""}quit and relaunch.`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await smoke();
