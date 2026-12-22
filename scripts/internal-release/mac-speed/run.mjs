import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, release } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { assets, build, environment, execute, here, makeRepository, revisions } from "./build.mjs";
import { chatIds, marker, navigation } from "./history.mjs";
import { engine, memory, otherApps, power, quiet, removeAttachment } from "./machine.mjs";
import { floors, rounds, schedule, summarize } from "./summary.mjs";

const timeout = 90_000, idleMs = 300_000;
const controller = new AbortController();
const { signal } = controller;
for (const event of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(event, () => controller.abort());

const report = {
  ok: false, stage: "arguments",
  workload: "Native Zeros Local Electron and Bun engine at each revision, production renderer assets, no account, no remote access. Not a signed-in packaged build.",
  method: { rounds, excludedWarmupsPerConfiguration: 1, idleMs, entries: 2500, chats: 10,
    cold: "Fresh app, engine and profile per launch. OS file caches are not cleared.",
    startMs: "Launch request to focused window, input and confirmed landing transcript",
    openMs: "First click on the 2,500-entry chat to its destination frame",
    switchMs: "Median of ten tab clicks to destination frames, returning to the long chat",
    idleMiB: "Sum of resident memory across the app and engine process trees after five idle minutes, each PID once. Shared pages may count more than once.",
    spread: "Min, max and median absolute deviation (MAD)",
    rule: "All six paired differences must have the same sign and their median magnitude must exceed the largest of the floor, 2% of the baseline median and 3 times paired MAD.",
    floors },
  warmups: [], samples: [],
};
const stage = name => { report.stage = name; };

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

async function measure(session, program, driver, turn) {
  const independent = turn.id.endsWith("-independent");
  const folder = mkdtempSync(join(session, "trial-"));
  const data = join(folder, "data");
  const server = await assets(program.cwd);
  let app, pid, env;
  try {
    stage("fresh profile");
    const repo = join(session, "notes");
    for (const dir of ["data/electron", "settings", "workspaces"]) mkdirSync(join(folder, dir), { recursive: true, mode: 0o700 });
    copyFileSync(program.template, join(data, "zeros.db"));
    writeFileSync(join(data, "app-settings.json"), JSON.stringify({ engineAfterQuit: "stop" }), { mode: 0o600 });
    env = {
      ...program.local(environment(join(folder, "home"))), ELECTRON_RENDERER_URL: server.origin,
      ZEROS_DATA_DIR: data, ZEROS_WORKSPACES_DIR: join(folder, "workspaces"), ZEROS_USER_SETTINGS_DIR: join(folder, "settings"),
      ...(independent ? { ZEROS_INDEPENDENT_ENGINE: "1" } : {}),
    };
    await execute(program.binPath, [join(here, "seed-window.cjs")], program.cwd,
      { ...env, ZEROS_SPEED_NAVIGATION: JSON.stringify(navigation(repo)) }, signal);
    stage("power and quiet desktop");
    await quiet(signal);
    power();
    stage("launch");
    const start = performance.now();
    app = await driver.electron.launch({ executablePath: program.binPath, cwd: program.cwd,
      args: [program.cwd, "--zeros-transcript-paint-benchmark"], env, timeout });
    const page = await app.firstWindow({ timeout });
    stage("usable window");
    await witness(page, 0);
    const startMs = performance.now() - start;
    const actual = await app.evaluate(({ app }) => [app.getPath("userData"), app.getPath("sessionData")]);
    if (realpathSync(actual[0]) !== data || realpathSync(actual[1]) !== join(data, "electron")) throw new Error("Profile mismatch");
    pid = engine(data, independent);
    const appPid = app.process().pid;
    const switchTo = async index => {
      signal.throwIfAborted();
      const click = await driver.measureSwitch(page, { kind: "chat", id: chatIds[index] }, timeout);
      if (click.status !== "observed" || !Number.isFinite(click.clickToDestinationFrameMs) || click.clickToDestinationFrameMs < 0)
        throw new Error("Missing destination frame");
      await witness(page, index);
      return click.clickToDestinationFrameMs;
    };
    stage("open long chat");
    const openMs = await switchTo(1);
    stage("switch ten chats");
    const clicks = [];
    for (const i of [2, 3, 4, 5, 6, 7, 8, 9, 0, 1]) clicks.push(await switchTo(i));
    const sorted = [...clicks].sort((a, b) => a - b);
    const switchMs = (sorted[4] + sorted[5]) / 2;
    stage("idle");
    const idleStart = performance.now();
    for (let tick = 0; tick < 10; tick++) {
      power();
      otherApps(appPid);
      await wait(Math.max(0, idleStart + (tick + 1) * idleMs / 10 - performance.now()), null, { signal });
    }
    const usage = memory(appPid, pid);
    const idleElapsedMs = performance.now() - idleStart;
    power();
    if (engine(data, independent) !== pid || idleElapsedMs > idleMs + 5000 || !await page.evaluate(() => document.hasFocus()))
      throw new Error("Interrupted sample");
    return { ...turn, startMs, openMs, switchMs, clicks, idleElapsedMs, ...usage };
  } finally {
    try {
      await closeApp(app, program, env, data, independent, pid);
      rmSync(folder, { recursive: true, force: true });
    } catch {
      stage("app and engine cleanup");
      throw new Error("Cleanup failed");
    } finally { await server.close(); }
  }
}

const builds = {};
let session, awake;
try {
  const [flag, candidate, ...extra] = process.argv.slice(2);
  if (process.platform !== "darwin" || process.getuid() === 0 || flag !== "--disposable-mac" || extra.length)
    throw new Error("Expected a disposable Mac");
  report.commits = revisions(candidate);
  stage("power and desktop");
  report.machine = { os: release(), arch: arch(), power: power() };
  otherApps();
  session = mkdtempSync(join(realpathSync("/tmp"), "zspeed-"));
  awake = spawn("/usr/bin/caffeinate", ["-di", "-w", String(process.pid)], { stdio: "ignore" });
  await once(awake, "spawn");
  mkdirSync(join(session, "schemas"));
  makeRepository(join(session, "notes"), join(session, "git-home"));
  for (const [name, sha] of Object.entries(report.commits)) {
    report.current = { id: name };
    builds[name] = await build(name, sha, session, stage, signal);
  }
  report.schemas = Object.fromEntries(Object.entries(builds).map(([name, item]) => [name, item.info]));
  report.history = new Set(Object.values(report.schemas).map(info => info.hash)).size === 1
    ? "One synthetic database copied fresh for every trial" : "One template per migration set from identical synthetic rows";
  for (const turn of schedule()) {
    report.current = turn;
    signal.throwIfAborted();
    if (awake.exitCode !== null || awake.signalCode !== null) throw new Error("Power assertion ended");
    const sample = await measure(session, builds[turn.id.split("-")[0]], builds.C.driver, turn);
    (turn.round ? report.samples : report.warmups).push(sample);
  }
  report.summary = summarize(report.samples);
  delete report.current;
  report.ok = true;
  stage("complete");
} catch {
  report.ok = false;
  if (signal.aborted) stage("interrupted");
} finally {
  awake?.kill();
  try {
    for (const item of Object.values(builds)) item.dispose();
    if (session) rmSync(session, { recursive: true, force: true, maxRetries: 3 });
    report.cleaned = report.stage !== "app and engine cleanup";
  } catch { report.cleaned = report.ok = false; }
  process.stdout.write(JSON.stringify(report) + "\n");
  if (!report.ok) process.exitCode = 1;
}
