import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, homedir, release } from "node:os";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { assets, environment, execute, here, prepared, revisions } from "./build.mjs";
import { chatIds, marker, navigation } from "./history.mjs";
import { engine, memory, otherApps, power, quiet, removeAttachment } from "./machine.mjs";
import { observeChoices } from "./choice.mjs";
import { floors, rounds, schedule, switches, switchTimes } from "./summary.mjs";
import { argumentsFor, cleanupReserveMs, hardStopMs, known, runTrials } from "./runner.mjs";
import { assemble, loadSession } from "./session.mjs";
import { refuseRealSignIn } from "../../smoke-installed-engine.mjs";

const timeout = 45_000;
// A made-up home has no Keychain, and macOS then stops the app with a dialog. All three builds run this way.
const mockKeychain = "--use-mock-keychain";
const controller = new AbortController();
const { signal } = controller;
for (const event of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(event, () => controller.abort());

const report = {
  ok: false, stage: "arguments",
  workload: "Native Zeros Local Electron and Bun engine at each revision, production renderer assets, no account, no remote access. This measures signed-out Local builds.",
  method: { rounds, excludedWarmupsPerBuild: 1, idleMs: 60_000, finalIdleMs: 300_000, hardStopMs, entries: 2500, chats: 10,
    cold: "Fresh app, engine and profile per launch. OS file caches are not cleared.",
    startMs: "Launch request to focused window, input and confirmed landing transcript",
    choice: "Row pointerdown to the first frame with the newest text and an editable input visible together",
    openMs: "First opening of the 2,500-entry chat",
    firstShortMs: "Median of eight first openings of short chats",
    returnShortMs: "Return to the landing chat",
    returnLongMs: "Return to the 2,500-entry chat",
    legacyOpenMs: "Playwright click start to authoritative confirmation for the first long chat",
    legacySwitchMs: "Median of the same automation clock for all ten switches, including first openings",
    idleMiB: "Sum of resident memory across the app and engine process trees after 60 idle seconds, each PID once. Shared pages may count more than once.",
    fiveMinuteMiB: "One descriptive observation at five minutes on each default build’s final round.",
    fixture: "Synthetic history written directly to an isolated database per migration set. Only synthetic navigation and quit preferences are seeded.",
    spread: "Min, max and median absolute deviation (MAD)",
    rule: "All paired differences must have the same sign and their median magnitude must exceed the largest of the floor, 2% of the baseline median 3 times paired MAD and half the paired range.",
    floors },
  warmups: [], samples: [],
};
// The final stage can be "deadline": what ran until then is on stderr and in `last`.
const stage = name => {
  if (name !== "deadline") report.last = name;
  report.stage = name;
  process.stderr.write(`[mac-speed] ${Math.round(performance.now() / 1000)}s ${report.current ? `${report.current.round}/${report.current.id} ` : ""}${name}\n`);
};

async function bounded(work, ms) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timeout")), ms); })]);
  } finally { clearTimeout(timer); }
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function closeApp(app, program, env, data, independent, pid) {
  const child = app?.process();
  try {
    if (app) await bounded(app.close(), 35_000);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await bounded(once(child, "exit"), 5000);
    }
    if (independent && existsSync(join(data, "engine-owner.lock"))) {
      await execute("bun", ["apps/desktop/src/cli.ts", "engine", "stop", "--root", program.cwd], program.cwd, env, undefined, 35_000);
    }
    for (let i = 0; i < 100 && alive(pid); i++) await wait(100);
    if (alive(pid) || existsSync(join(data, "engine-owner.lock"))) throw new Error("Engine still running");
    removeAttachment(data);
  }
}

async function witness(page, index) {
  await page.waitForFunction(({ chatId, text }) => {
    const active = document.querySelector(`.zeros-agent-messages[data-local-transcript-benchmark-chat-id="${chatId}"][data-local-transcript-benchmark-active="true"]`);
    return window.__ZEROS_NATIVE__?.localDevelopment === true && document.hasFocus() &&
      window.__ZEROS_TRANSCRIPT_BENCHMARK_NAVIGATION__?.().chatId === chatId &&
      active?.dataset.localTranscriptPaint === "authoritative" && active.textContent.includes(text) &&
      active.getBoundingClientRect().height > 0 && [...document.querySelectorAll('[data-composer-pane] [contenteditable="true"], [data-composer-pane] textarea:not(:disabled)')]
        .some(input => input.getBoundingClientRect().height > 0);
  }, { chatId: chatIds[index], text: marker(index) }, { timeout });
}

function trial(session, program, driver, turn) {
  const independent = turn.id.endsWith("-independent");
  const folder = mkdtempSync(join(session, "trial-"));
  const data = join(folder, "data");
  let app, pid, env, server, launching;
  async function measure() {
    stage("fresh profile");
    const local = program.local(environment(join(folder, "home")));
    server = await assets(program.cwd, Number(local.ZEROS_VITE_PORT));
    const repo = join(session, "notes");
    // The independent engine keeps its key with macOS's own tool, in this account's Keychain.
    mkdirSync(join(folder, "home", "Library"), { recursive: true, mode: 0o700 });
    symlinkSync(join(homedir(), "Library", "Keychains"), join(folder, "home", "Library", "Keychains"));
    for (const dir of ["data/electron", "settings", "workspaces"]) mkdirSync(join(folder, dir), { recursive: true, mode: 0o700 });
    copyFileSync(program.template, join(data, "zeros.db"));
    writeFileSync(join(data, "app-settings.json"), JSON.stringify({ engineAfterQuit: "stop" }), { mode: 0o600 });
    env = {
      ...local, ELECTRON_RENDERER_URL: server.origin,
      ZEROS_DATA_DIR: data, ZEROS_WORKSPACES_DIR: join(folder, "workspaces"), ZEROS_USER_SETTINGS_DIR: join(folder, "settings"),
      ...(independent ? { ZEROS_INDEPENDENT_ENGINE: "1" } : {}),
    };
    stage("seed navigation");
    await execute(program.binPath, [join(here, "seed-window.cjs"), mockKeychain], program.cwd,
      { ...env, ZEROS_SPEED_NAVIGATION: JSON.stringify(navigation(repo)) }, signal);
    stage("power and quiet desktop");
    await quiet(signal);
    power();
    stage("launch");
    const start = performance.now();
    signal.throwIfAborted();
    launching = driver.electron.launch({ executablePath: program.binPath, cwd: program.cwd,
      args: [program.cwd, "--zeros-transcript-paint-benchmark", mockKeychain], env, timeout });
    app = await launching;
    signal.throwIfAborted();
    stage("first window");
    const page = await app.firstWindow({ timeout });
    stage("usable window");
    await witness(page, 0);
    const startMs = performance.now() - start;
    signal.throwIfAborted();
    const partial = report.partial = { startMs };
    stage("profile check");
    const actual = await app.evaluate(({ app }) => [app.getPath("userData"), app.getPath("sessionData")]);
    if (realpathSync(actual[0]) !== data || realpathSync(actual[1]) !== join(data, "electron")) throw new Error("Profile mismatch");
    pid = engine(data, independent);
    const appPid = app.process().pid;
    await page.evaluate(observeChoices, { ids: chatIds, texts: chatIds.map((_, index) => marker(index)) });
    const switchTo = async index => {
      signal.throwIfAborted();
      await page.locator("[data-session-crumb]").first().click({ timeout });
      const row = page.locator(`[data-session-row="${chatIds[index]}"]`);
      await row.waitFor({ timeout });
      const from = performance.now();
      await row.click({ timeout });
      await witness(page, index);
      const automationMs = performance.now() - from;
      const sample = await page.waitForFunction(id => {
        const choice = window.__macSpeedChoice;
        return choice?.id === id && Number.isFinite(choice.pressMs) && choice;
      }, chatIds[index], { timeout });
      const { pressMs } = await sample.jsonValue();
      return { index, pressMs, automationMs };
    };
    stage("open long chat");
    const first = await switchTo(1);
    partial.openMs = first.pressMs;
    partial.legacyOpenMs = first.automationMs;
    stage("switch ten chats");
    const clicks = partial.clicks = [];
    for (const i of switches) clicks.push(await switchTo(i));
    Object.assign(partial, switchTimes(clicks));
    stage("idle");
    const idleStart = performance.now();
    for (let elapsed = 10_000; elapsed <= turn.idleMs; elapsed += 10_000) {
      await wait(Math.max(0, idleStart + elapsed - performance.now()), null, { signal });
      power();
      otherApps(appPid);
      if (elapsed !== 60_000 && elapsed !== 300_000) continue;
      const usage = memory(appPid, pid);
      const actual = performance.now() - idleStart;
      if (engine(data, independent) !== pid || actual > elapsed + 5000 || !await page.evaluate(() => document.hasFocus()))
        throw new Error("Interrupted sample");
      if (elapsed === 60_000) Object.assign(partial, usage, { idleElapsedMs: actual });
      else Object.assign(partial, { fiveMinuteMiB: usage.idleMiB, fiveMinuteElapsedMs: actual });
    }
    return partial;
  }
  async function close() {
    if (launching && !app) app = await launching.catch(() => undefined);
    try {
      await closeApp(app, program, env, data, independent, pid);
      rmSync(folder, { recursive: true, force: true });
    } catch {
      stage("app and engine cleanup");
      throw new Error("Cleanup failed");
    } finally { await server?.close(); }
  }
  return { measure, close };
}

const began = performance.now();
let session, awake, watchdog;
function finish() {
  process.stdout.write(JSON.stringify(report) + "\n");
  if (!report.ok) process.exitCode = 1;
}

try {
  const { action, target } = argumentsFor(process.argv.slice(2), process.platform, process.getuid?.());
  report.action = action;
  if (action === "build") {
    report.commits = revisions(target);
    report.session = await assemble(report.commits, stage, signal);
    stage("built");
    report.ok = true;
  } else {
    if (action === "measure") {
      report.missing = schedule();
      watchdog = setTimeout(() => {
        report.ok = report.cleaned = false;
        stage("deadline");
        process.stdout.write(JSON.stringify(report) + "\n", () => process.exit(1));
      }, hardStopMs);
    }
    // The app gets a link to this account's Keychain.
    if (action !== "clean") refuseRealSignIn();
    stage("load builds");
    const manifest = loadSession(target);
    session = target;
    report.commits = manifest.commits;
    if (action === "clean") {
      stage("clean");
      report.ok = true;
    } else {
      const builds = {};
      for (const id of Object.keys(report.commits)) builds[id] = await prepared(id, session, manifest.builds[id]);
      report.schemas = Object.fromEntries(Object.entries(builds).map(([name, item]) => [name, item.info]));
      report.history = new Set(Object.values(report.schemas).map(info => info.hash)).size === 1
        ? "One synthetic database copied fresh for every trial" : "One template per migration set from identical synthetic rows";
      stage("power and desktop");
      report.machine = { os: release(), arch: arch(), power: power() };
      otherApps();
      awake = spawn("/usr/bin/caffeinate", ["-di", "-w", String(process.pid)], { stdio: "ignore" });
      await once(awake, "spawn");
      await runTrials(report, controller, turn => {
        if (awake.exitCode !== null || awake.signalCode !== null) throw new Error("Power assertion ended");
        delete report.partial;
        return trial(session, builds[turn.id.split("-")[0]], builds.C.driver, turn);
      }, Math.max(0, hardStopMs - cleanupReserveMs - (performance.now() - began)));
      if (report.ok) delete report.partial;
    }
  }
} catch (error) {
  report.ok = false;
  report.problem ??= known(error);
  if (signal.aborted) stage("interrupted");
} finally {
  awake?.kill();
  if (session) {
    try {
      if (report.stage === "app and engine cleanup") throw new Error("App still running");
      await rm(session, { recursive: true, force: true, maxRetries: 3 });
      report.cleaned = true;
    } catch { report.cleaned = report.ok = false; }
  }
  clearTimeout(watchdog);
  finish();
}
