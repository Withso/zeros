#!/usr/bin/env node
// Run on a disposable macOS account with an unlocked login Keychain.
import assert from "node:assert/strict";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { tmpdir, userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ownerAlive, readRegularFile } from "./exclusive-file-lock.mjs";
import { pickLocalPorts } from "./electron-local.mjs";

export function assertBuild(plist) {
  assert.equal(plist.CFBundleIdentifier, "com.zeros.dev");
  assert.equal(plist.CFBundleExecutable, "Zeros Dev");
  assert.deepEqual(plist.CFBundleURLTypes.flatMap(entry => entry.CFBundleURLSchemes), ["zeros-dev"]);
}

export function isolatedEnvironment(root, port, platform = process.platform, account) {
  const slug = basename(root).toLowerCase();
  const mac = platform === "darwin";
  const home = mac ? account ?? userInfo().homedir : join(root, "home");
  const data = mac
    ? join(home, "Library", "Application Support", "com.zeros.dev._installed." + slug)
    : join(home, ".local", "share", "zeros-dev-" + slug);
  return {
    data,
    project: join(home, mac ? ".zeros-dev-_installed." + slug : ".zeros-dev", "default-project"),
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: root,
      SHELL: "/bin/sh", LANG: "en_US.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      ZEROS_ISOLATE: "1", ZEROS_CHANNEL: "dev", ZEROS_INSTANCE: slug, ZEROS_ENGINE_BASE_PORT: String(port),
    },
  };
}

export function reserveMacProfile({ data, project, env }) {
  const slug = env.ZEROS_INSTANCE;
  assert(/^zeros-installed-[a-z0-9]{6}$/.test(slug) && basename(env.TMPDIR).toLowerCase() === slug);
  const home = realpathSync(env.HOME);
  const name = "com.zeros.dev._installed." + slug;
  assert.equal(data, join(home, "Library", "Application Support", name));
  assert.equal(project, join(home, ".zeros-dev-_installed." + slug, "default-project"));
  const owned = [];
  const release = () => {
    for (const { path, identity } of owned) {
      const current = lstatSync(path, { bigint: true });
      assert(current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino);
    }
    for (const { path } of owned) {
      // Managed agent runtimes are installed read-only.
      execFileSync("chmod", ["-R", "u+w", path], { stdio: "ignore" });
      rmSync(path, { recursive: true });
    }
  };
  try {
    for (const path of [data, dirname(project), join(home, "zeros-dev-_installed." + slug), join(home, "Library", "Logs", name)]) {
      assert.equal(realpathSync(dirname(path)), dirname(path));
      mkdirSync(path, { mode: 0o700 });
      owned.push({ path, identity: lstatSync(path, { bigint: true }) });
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

const SAFE_STORAGE = "Zeros Dev Safe Storage";
const MISSING_ITEM = 44;
const keychain = args => spawnSync("/usr/bin/security", args, { stdio: "ignore", timeout: 10_000 }).status;

/**
 * At every start the app reads the models of a signed-in Antigravity, with
 * the account's own sign-in. A test must not use that. Asks only whether
 * there is one, never for its value.
 */
export function refuseRealSignIn(home = userInfo().homedir, security = keychain, platform = process.platform) {
  const file = existsSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"));
  const status = platform === "darwin" ? security(["find-generic-password", "-s", "gemini", "-a", "antigravity"]) : MISSING_ITEM;
  if (file || status === 0)
    throw new Error("This computer has a real Antigravity sign-in, and the app would use it. Run this on another computer.");
  if (status !== MISSING_ITEM)
    throw new Error("This Mac's Keychain couldn't be checked for a real Antigravity sign-in. Unlock it, then run this again.");
}

/**
 * Chromium keeps one Keychain item for the app's name. Each ad hoc build has
 * its own signature, so an item an earlier build left makes macOS ask for a
 * password before any window opens. The sign-in routing file is encrypted
 * with it, so one is unreadable without the other. Refuses to start with
 * either there, and removes what this run creates.
 */
export function reserveSafeStorage(home = userInfo().homedir, security = keychain) {
  const find = () => security(["find-generic-password", "-s", SAFE_STORAGE]);
  const routing = join(home, ".zeros-dev", "callbacks", "secrets.json");
  if (find() !== MISSING_ITEM)
    throw new Error(`This Mac still has the "${SAFE_STORAGE}" Keychain item of an earlier build. Check that a test created it, remove it, then run this again.`);
  if (existsSync(routing))
    throw new Error(`This Mac still has sign-in routing data from the "${SAFE_STORAGE}" item of an earlier build. Check that a test created it, remove it, then run this again.`);
  return () => {
    rmSync(routing, { force: true });
    if (find() === MISSING_ITEM) return;
    assert.equal(security(["delete-generic-password", "-s", SAFE_STORAGE]), 0);
    assert.equal(find(), MISSING_ITEM);
  };
}

export async function readOwnerHealth(base, port, published) {
  assert(Number.isInteger(port) && port >= base && port < base + 8 && port === published);
  const response = await fetch("http://127.0.0.1:" + port + "/health",
    { redirect: "error", signal: globalThis.AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  return response.json();
}

export function checkOwner(lock, manifest, health, port) {
  assert(lock.mode === "service" && Number.isSafeInteger(lock.pid) && lock.pid > 1);
  assert(typeof lock.bootId === "string" && lock.bootId && lock.bootId === manifest.ownerBootId && lock.pid === manifest.pid);
  assert(Number.isInteger(port) && port > 0 && port <= 65535 && manifest.port === port);
  assert(health.status === "ok" && typeof health.instance === "string" && health.instance && health.instance === manifest.instance);
}

export function storedWorkspace({ data, env }) {
  const file = join(data, "zeros.db");
  assert(realpathSync(file) === file && lstatSync(file).isFile());
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT w.id, w.canonical_id, w.path, c.id AS chat
      FROM workspaces w JOIN chats c ON c.folder = w.path
      WHERE w.organization_id IS NULL AND w.placement = 'local' AND c.title = 'Existing work'`).all();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert(row.id && row.chat && row.canonical_id);
    const worktree = realpathSync(row.path);
    assert(worktree === row.path && worktree.startsWith(env.HOME + "/"));
    assert(readRegularFile(join(worktree, "README.md")) === row.id + "\n");
    return { ...row, inode: lstatSync(file, { bigint: true }).ino };
  } finally {
    db.close();
  }
}

function packagedApp(bundle) {
  const app = realpathSync(bundle);
  const contents = join(app, "Contents");
  const stdio = ["ignore", "pipe", "ignore"];
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio, timeout: 60_000 });
  const plist = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(contents, "Info.plist")], { stdio });
  assertBuild(JSON.parse(plist));
  return { executablePath: join(contents, "MacOS", "Zeros Dev"), engine: join(contents, "Resources", "zeros-engine") };
}

async function bounded(operation, timeout = 45_000) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Deadline exceeded")), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function smoke(bundle) {
  assert(process.platform === "darwin" && process.arch === "arm64" && process.getuid() !== 0);
  refuseRealSignIn();
  const { executablePath, engine } = packagedApp(bundle);
  const { _electron } = await import("@playwright/test");
  const { engineBase } = await pickLocalPorts(randomUUID());
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-installed-")));
  const fixture = isolatedEnvironment(root, engineBase);
  const { data, project, env } = fixture;
  const lockFile = join(data, "engine-owner.lock");
  const keyFile = join(data, "engine-service", "desktop.key");
  const options = { env, cwd: root, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 45_000 };
  const control = { ...env };
  delete control.ZEROS_CHANNEL;
  const command = action => execFileSync(engine, ["engine", action], { ...options, env: control }).trim();
  const profileTask = action => execFileSync("bun", ["--no-env-file", "--define", "__ZEROS_INSTALLED_DEV_PROFILE__:true",
    fileURLToPath(new URL("./fixtures/installed-engine-profile.ts", import.meta.url)), action], {
    ...options, env: { ...env, PATH: process.env.PATH },
  });

  let app;
  let snapshot;
  async function owner(port) {
    console.log("[installed] verify profile owner");
    const lock = JSON.parse(readRegularFile(lockFile));
    assert(lock.directory === data && ownerAlive(lock) && lock.pid !== app?.process().pid);
    const directory = join(data, "engines");
    const paths = readdirSync(directory).map(name => join(directory, name, "engine.json")).filter(existsSync);
    assert.equal(paths.length, 1);
    const manifest = JSON.parse(readRegularFile(paths[0]));
    assert.equal(manifest.root, project);
    assert(command("status").startsWith("Engine running • PID " + lock.pid + " "));
    checkOwner(lock, manifest, await readOwnerHealth(engineBase, port, manifest.port), port);
    assert.deepEqual(storedWorkspace(fixture), snapshot);
    return { pid: lock.pid, boot: lock.bootId, instance: manifest.instance, port };
  }

  async function windowOwner(win) {
    console.log("[installed] mount renderer and read engine identity");
    await win.waitForSelector("#root > *", { state: "attached", timeout: 40_000 });
    const state = await bounded(win.evaluate(async () => {
      const native = globalThis.__ZEROS_NATIVE__;
      return {
        document: globalThis.location.protocol, local: native.localDevelopment,
        info: await native.invoke("app_info"), port: await native.invoke("get_engine_port"),
        project: await native.invoke("get_engine_root"),
      };
    }), 80_000);
    assert(state.document === "file:" && !state.local && state.info.channel === "dev" && state.info.runtimeMode === "prod");
    assert(state.project === project && Number.isInteger(state.port));
    return owner(state.port);
  }

  async function launch() {
    // Leave the channel to main's compile-time setting, as on a Finder launch.
    const desktop = { ...env };
    delete desktop.ZEROS_CHANNEL;
    app = await _electron.launch({ executablePath, env: desktop, cwd: root, timeout: 80_000 });
    console.log("[installed] verify desktop paths");
    const paths = await bounded(app.evaluate(({ app }) => ({
      packaged: app.isPackaged, data: app.getPath("userData"), session: app.getPath("sessionData"),
    })));
    assert(paths.packaged && realpathSync(paths.data) === data && realpathSync(paths.session) === join(data, "electron"));
    return app.firstWindow({ timeout: 60_000 });
  }

  /** The person's answer to the quit dialog; null when it must not appear. */
  async function answerQuit(button) {
    await bounded(app.evaluate(({ dialog }, wanted) => {
      dialog.showMessageBox = async (...args) => {
        const response = args.at(-1).buttons.indexOf(wanted);
        if (response < 0) throw new Error("Unexpected quit dialog");
        return { response, checkboxChecked: false };
      };
    }, button));
  }

  async function quit() {
    const child = app.process();
    const exited = new Promise(resolve => child.once("exit", resolve));
    await bounded(app.close());
    assert.equal(await bounded(exited), 0);
    app = undefined;
  }

  async function stop() {
    const lock = JSON.parse(readRegularFile(lockFile));
    assert(lock.directory === data && lock.mode === "service");
    assert.equal(command("stop"), "Engine stopped");
    const deadline = Date.now() + 10_000;
    while (ownerAlive(lock) && Date.now() < deadline) await wait(100);
    assert(!ownerAlive(lock));
    assert.equal(command("status"), "Engine stopped");
    assert(!existsSync(lockFile));
  }

  async function cliFirst() {
    const child = spawn(engine, ["engine", "start"], { cwd: root, env: control, stdio: ["ignore", "pipe", "ignore"] });
    const exited = once(child, "exit");
    try {
      await bounded(Promise.race([
        new Promise(resolve => {
          let pending = "";
          child.stdout.setEncoding("utf8").on("data", chunk => {
            pending = (pending + chunk).slice(-4096);
            if (pending.includes("Local profile service ready")) resolve();
          });
        }),
        exited.then(() => { throw new Error("Engine exited before attachment"); }),
      ]));
      const live = await windowOwner(await launch());
      assert.equal(live.pid, child.pid);
      await quit();
      assert.deepEqual(await owner(live.port), live);
      await stop();
      assert.equal((await bounded(exited))[0], 0);
    } finally {
      if (child.exitCode === null && !child.signalCode && child.pid) {
        child.kill("SIGTERM");
        await bounded(exited);
      }
    }
  }

  let release;
  let releaseStorage;
  try {
    releaseStorage = reserveSafeStorage();
    release = reserveMacProfile(fixture);
    console.log("[installed] prepare isolated worktree");
    profileTask("seed");
    snapshot = storedWorkspace(fixture);
    assert(!existsSync(lockFile) && !existsSync(keyFile));
    console.log("[installed] launch signed Dev app");
    const first = await launch();
    const live = await windowOwner(first);
    assert(existsSync(keyFile));
    console.log("[installed] close and reopen window");
    await bounded(Promise.all([first.waitForEvent("close"), first.close({ runBeforeUnload: true })]));
    assert.deepEqual(await owner(live.port), live);
    const [next] = await bounded(Promise.all([
      app.waitForEvent("window", { timeout: 30_000 }),
      app.evaluate(({ app }) => { app.emit("activate"); }),
    ]));
    assert.deepEqual(await windowOwner(next), live);
    console.log("[installed] first quit asks, then quit and reattach");
    await answerQuit("Keep in Background");
    await quit();
    assert.deepEqual(await owner(live.port), live);
    assert.deepEqual(await windowOwner(await launch()), live);
    console.log("[installed] stop active owner and recover");
    await stop();
    await quit();
    const restarted = await windowOwner(await launch());
    assert(restarted.boot !== live.boot && restarted.instance !== live.instance);
    await quit();
    assert.deepEqual(await owner(restarted.port), restarted);
    await stop();
    assert.deepEqual(storedWorkspace(fixture), snapshot);
    console.log("[installed] stop the engine with the app when that choice is remembered");
    const quitWhileWorking = async button => {
      const win = await launch();
      const live = await windowOwner(win);
      await answerQuit(button);
      await bounded(win.evaluate(() => globalThis.__ZEROS_NATIVE__.invoke("quit_confirm_report", { working: 1 })));
      await quit();
      return live;
    };
    const stoppedWithApp = () => {
      assert(!existsSync(lockFile));
      assert.equal(command("status"), "Engine stopped");
      assert.deepEqual(storedWorkspace(fixture), snapshot);
    };
    await quitWhileWorking("Quit Completely");
    stoppedWithApp();
    // Nothing is running, so this quit follows that answer without asking.
    await windowOwner(await launch());
    await answerQuit(null);
    await quit();
    stoppedWithApp();
    const kept = await quitWhileWorking("Keep in Background");
    assert.deepEqual(await owner(kept.port), kept);
    await stop();
    console.log("[installed] start with CLI and attach the signed app");
    await cliFirst();
    assert.deepEqual(storedWorkspace(fixture), snapshot);
  } finally {
    if (app) {
      const child = app.process();
      try { await quit(); } catch {
        if (child.exitCode === null && !child.signalCode) {
          child.kill("SIGKILL");
          await bounded(new Promise(resolve => child.once("exit", resolve)), 5000);
        }
      }
    }
    if (release) {
      if (existsSync(lockFile)) await stop();
      if (existsSync(keyFile)) profileTask("cleanup");
      assert(!existsSync(keyFile) && !existsSync(lockFile));
      release();
    }
    releaseStorage?.();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert(process.argv.length === 4 && process.argv[2] === "--disposable-mac");
    await smoke(process.argv[3]);
    console.log("[installed] PASS signed app, single writer, persisted workspace, quit, restart and cleanup");
  } catch (error) {
    const reason = error?.name === "TimeoutError" ? "timed out" : error instanceof assert.AssertionError ? "mismatched state" : "failed";
    const line = error?.stack?.match(/smoke-installed-engine\.mjs:(\d+):/)?.[1];
    if (error?.message?.includes(SAFE_STORAGE) || error?.message?.includes("Antigravity")) console.error("[installed] " + error.message);
    console.error(`[installed] ${reason}${line ? " at line " + line : ""}. Use node scripts/smoke-installed-engine.mjs --disposable-mac '<Dev app>.app' on a disposable Apple Silicon Mac.`);
    process.exitCode = 1;
  }
}
