import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { assertNoLinkedProfileEntries } from "./transcript-profile-guard.mjs";
import { _electron as electron } from "@playwright/test";

export const TRANSCRIPT_MARKS = {
  rendererBoot: "zeros:renderer:boot",
  bridgeReady: "zeros:local-transcript:bridge-ready",
  authoritativeWindow: "zeros:local-transcript:authoritative-window",
  firstVisiblePaint: "zeros:local-transcript:first-visible-paint",
  cachePaint: "zeros:local-transcript:cache-paint",
  authoritativePaint: "zeros:local-transcript:authoritative-paint",
  rendererToAuthoritativePaint: "zeros:local-transcript:renderer-to-authoritative-paint",
  paintProbeOverhead: "zeros:local-transcript:paint-probe-overhead",
  switchClick: "zeros:local-transcript:switch-click",
  switchDestinationFrame: "zeros:local-transcript:switch-destination-frame",
};

const MAIN_MARKS = ["zeros:main:process-start", "zeros:main:window-shown"];
const MINIMUM_RUNS = 5;
const DEFAULT_TIMEOUT_MS = 120_000;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function parseBenchmarkOptions(argv) {
  const options = { runs: MINIMUM_RUNS, appArgs: [], switchTargets: [], timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inlineValue] = argv[index].split(/=(.*)/s, 2);
    if (flag === "--help") {
      options.help = true;
      continue;
    }
    const value = inlineValue ?? argv[++index];
    if (!value) throw new Error(`Missing value for ${flag}`);
    if (flag === "--executable") options.executable = value;
    else if (flag === "--data-dir") options.dataDir = value;
    else if (flag === "--app-arg") options.appArgs.push(value);
    else if (flag === "--expected-chat-id") options.expectedChatId = value;
    else if (flag === "--expected-workspace-id") options.expectedWorkspaceId = value;
    else if (flag === "--switch-chat-id") options.switchTargets.push({ kind: "chat", id: value });
    else if (flag === "--switch-workspace-id") options.switchTargets.push({ kind: "workspace", id: value });
    else if (flag === "--source-revision") options.sourceRevision = value;
    else if (flag === "--build-label") options.buildLabel = value;
    else if (flag === "--runs") options.runs = Number(value);
    else if (flag === "--timeout-ms") options.timeoutMs = Number(value);
    else if (flag === "--scroll-back-step") options.scrollBackStepPx = Number(value);
    else throw new Error(`Unknown option: ${flag}`);
  }
  if (options.help) return options;
  if (!options.executable || !options.dataDir || !options.expectedChatId || !options.expectedWorkspaceId || !options.sourceRevision || !options.buildLabel) {
    throw new Error("Usage: node scripts/benchmark-local-transcript-paint.mjs --executable <Electron app binary> --data-dir <existing isolated data root> --expected-chat-id <opaque chat id> --expected-workspace-id <opaque workspace id> --source-revision <sha> --build-label <label> [--runs 5] [--switch-chat-id <id>] [--switch-workspace-id <id>] [--scroll-back-step <px per frame>]");
  }
  if (!Number.isInteger(options.runs) || options.runs < MINIMUM_RUNS) {
    throw new Error(`--runs must be an integer of at least ${MINIMUM_RUNS}`);
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error("--timeout-ms must be a positive number");
  }
  for (const id of [options.expectedChatId, options.expectedWorkspaceId, ...options.switchTargets.map((target) => target.id)]) {
    if (!SAFE_ID.test(id)) throw new Error("Chat and workspace IDs must be safe opaque ASCII identifiers");
  }
  if (options.switchTargets.length === 0) throw new Error("Add a repeated --switch-chat-id or --switch-workspace-id to measure destination frames");
  if (options.switchTargets.some((target) => target.kind === "chat" && target.id === options.expectedChatId)) {
    throw new Error("A switch chat must differ from --expected-chat-id");
  }
  if (options.switchTargets.some((target) => target.kind === "workspace" && target.id === options.expectedWorkspaceId)) {
    throw new Error("A switch workspace must differ from --expected-workspace-id");
  }
  if (options.scrollBackStepPx !== undefined &&
      (!Number.isInteger(options.scrollBackStepPx) || options.scrollBackStepPx < 1 || options.scrollBackStepPx > 4000)) {
    throw new Error("--scroll-back-step must be an integer from 1 to 4000 pixels per frame");
  }
  if (!/^[A-Za-z0-9._:+-]{1,80}$/.test(options.sourceRevision) || !/^[A-Za-z0-9._:+-]{1,64}$/.test(options.buildLabel)) {
    throw new Error("--source-revision and --build-label must be safe ASCII labels");
  }
  return options;
}

export function summarizeBenchmarkRuns(samples) {
  if (!Array.isArray(samples) || samples.length < MINIMUM_RUNS) {
    throw new Error(`At least ${MINIMUM_RUNS} completed runs are required`);
  }
  const names = Object.keys(samples[0] ?? {}).sort();
  if (names.length === 0) throw new Error("Benchmark samples must contain numeric metrics");
  for (const sample of samples) {
    if (!sample || Object.keys(sample).sort().join("\0") !== names.join("\0")) {
      throw new Error("Benchmark metrics must be finite and consistent across runs");
    }
    for (const name of names) {
      const value = sample[name];
      if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
        throw new Error("Benchmark metrics must be finite and consistent across runs");
      }
    }
  }
  const medians = {};
  const observedRuns = {};
  for (const name of names) {
    const values = samples.map((sample) => sample[name]).filter((value) => value !== null).sort((a, b) => a - b);
    observedRuns[name] = values.length;
    if (values.length === 0) {
      medians[name] = null;
    } else {
      const middle = Math.floor(values.length / 2);
      medians[name] = values.length % 2 === 0
        ? (values[middle - 1] + values[middle]) / 2
        : values[middle];
    }
  }
  return { runs: samples.length, medians, observedRuns };
}

export function summarizeSwitchSamples(samples) {
  const groups = new Map();
  for (const sample of samples) {
    const key = `${sample.targetKind}:${sample.targetId}`;
    const group = groups.get(key) ?? { targetKind: sample.targetKind, targetId: sample.targetId, samples: [] };
    group.samples.push(sample.clickToDestinationFrameMs);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    if (group.samples.length < MINIMUM_RUNS) {
      return {
        targetKind: group.targetKind,
        targetId: group.targetId,
        runs: group.samples.length,
        medians: { clickToDestinationFrameMs: null },
        observedRuns: { clickToDestinationFrameMs: group.samples.filter((value) => value !== null).length },
      };
    }
    return {
      targetKind: group.targetKind,
      targetId: group.targetId,
      ...summarizeBenchmarkRuns(group.samples.map((value) => ({ clickToDestinationFrameMs: value }))),
    };
  });
}

/** Scroll the expected chat from its bottom to its first message at a fixed
 * speed, one step per frame. Older history pages in on the way; `topWaitMs`
 * is time spent at the top before the next page grew the transcript (the
 * final settle window is excluded). A blank frame is one where three probe
 * points down the viewport's centre all hit an unrendered turn box. */
export async function measureScrollBack(page, chatId, stepPx, timeoutMs) {
  return page.evaluate(async ({ chatId, stepPx, timeoutMs, settleMs }) => {
    const root = Array.from(document.querySelectorAll(".zeros-agent-messages[data-local-transcript-benchmark-chat-id]"))
      .find((candidate) => candidate.getAttribute("data-local-transcript-benchmark-chat-id") === chatId && candidate.checkVisibility());
    const scroller = root?.closest(".zeros-agent-body");
    if (!root || !scroller) return { status: "scroller-missing" };
    scroller.scrollTop = scroller.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 800));
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    const box = scroller.getBoundingClientRect();
    const deltas = [];
    let blankFrames = 0, pages = 0, topWaitMs = 0, height = scroller.scrollHeight, idleSince = null;
    const start = performance.now();
    let last = start;
    while (performance.now() - start < timeoutMs) {
      if (scroller.scrollTop > 0) { scroller.scrollTop -= stepPx; idleSince = null; }
      await frame();
      const now = performance.now(), delta = now - last;
      last = now;
      deltas.push(delta);
      if (scroller.scrollHeight !== height) { pages += 1; height = scroller.scrollHeight; idleSince = null; }
      if (scroller.scrollTop <= 0) {
        idleSince ??= now;
        if (now - idleSince > settleMs) break;
        topWaitMs += delta;
      }
      const unrendered = [0.25, 0.5, 0.75].filter((fraction) => {
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height * fraction);
        return !!hit && (hit.classList.contains("zeros-agent-turn") || hit === scroller || hit === root);
      }).length;
      if (unrendered === 3) blankFrames += 1;
    }
    const sorted = [...deltas].sort((a, b) => a - b);
    const at = (fraction) => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))].toFixed(1));
    return {
      status: scroller.scrollTop <= 0 ? "complete" : "timeout",
      stepPx, frames: deltas.length, heightPx: height, heightChanges: pages,
      topWaitMs: Math.round(Math.max(0, topWaitMs - settleMs)), blankFrames,
      frameP50Ms: at(0.5), frameP95Ms: at(0.95), frameMaxMs: at(1), framesOver33Ms: deltas.filter((delta) => delta > 33).length,
    };
  }, { chatId, stepPx, timeoutMs, settleMs: 1_500 });
}

export function summarizeScrollBackSamples(samples) {
  const complete = samples.filter((sample) => sample?.status === "complete");
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
    return sorted.length === 0 ? null : sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  return {
    runs: samples.length,
    completeRuns: complete.length,
    medians: Object.fromEntries(["topWaitMs", "blankFrames", "frameP95Ms", "frameMaxMs"]
      .map((name) => [name, median(complete.map((sample) => sample[name]))])),
    maxBlankFrames: complete.length ? Math.max(...complete.map((sample) => sample.blankFrames)) : null,
  };
}

async function verifyInputs(options) {
  const executable = path.resolve(options.executable);
  const dataDir = path.resolve(options.dataDir);
  assertNoLinkedProfileEntries(dataDir);
  const [executableStat, profileStat] = await Promise.all([stat(executable), stat(dataDir)]);
  if (!executableStat.isFile() || !profileStat.isDirectory()) {
    throw new Error("The executable must be a file and --data-dir must be an existing directory");
  }
  if (process.platform !== "win32") await access(executable, constants.X_OK);
  return { executable: await realpath(executable), dataDir: await realpath(dataDir) };
}

function epochFor(entry, timeOrigin) {
  const epoch = entry?.detail?.epochMs;
  if (typeof epoch === "number" && Number.isFinite(epoch)) return epoch;
  return entry ? timeOrigin + entry.startTime : null;
}

function markFor(entries, name, chatId) {
  return entries.find((entry) => entry.name === name && entry.entryType === "mark" &&
    (chatId === undefined ? entry.detail?.chatId === undefined : entry.detail?.chatId === chatId)) ?? null;
}

function elapsed(end, start) {
  return end === null || start === null ? null : end - start;
}

function summarizePaintProbeOverhead(scanDetails) {
  if (scanDetails.length === 0) return null;
  const scanMs = scanDetails.reduce((total, detail) => total + (Number(detail.scanMs) || 0), 0);
  return {
    events: scanDetails.length,
    retiredObservers: scanDetails.filter((item) => item.observerRetired === true).length,
    completedWitnesses: scanDetails.filter((item) => item.completed === true).length,
    scans: scanDetails.reduce((total, item) => total + (Number(item.scanCount) || 0), 0),
    rowsScanned: scanDetails.reduce((total, item) => total + (Number(item.rowsScanned) || 0), 0),
    scanMs,
    observerCallbacks: scanDetails.reduce((total, item) => total + (Number(item.observerCallbacks) || 0), 0),
    scheduleCalls: scanDetails.reduce((total, item) => total + (Number(item.scheduleCalls) || 0), 0),
    observerEvents: scanDetails,
  };
}

export function commonStartIntervalIntersectionMs(firstEnd, secondEnd, start) {
  if (firstEnd === null || secondEnd === null || start === null) return null;
  return Math.max(0, Math.min(firstEnd, secondEnd) - start);
}

async function readRendererTimeline(page, chatId) {
  return page.evaluate(({ marks, chatId }) => {
    const roots = Array.from(document.querySelectorAll(".zeros-agent-messages[data-local-transcript-benchmark-chat-id]"));
    const target = roots.find((root) => root.getAttribute("data-local-transcript-benchmark-chat-id") === chatId &&
      root.getAttribute("data-local-transcript-benchmark-active") === "true" &&
      root.getAttribute("data-local-transcript-paint") === "authoritative");
    const sequence = Number(target?.getAttribute("data-local-transcript-benchmark-sequence")) || null;
    const all = performance.getEntries();
    const names = new Set(Object.values(marks));
    const entries = all.filter((entry) => names.has(entry.name) &&
      (entry.name === marks.rendererBoot || entry.name === marks.switchClick ||
       entry.name === marks.switchDestinationFrame || entry.name === marks.paintProbeOverhead ||
       entry.detail?.chatId === chatId));
    return {
      timeOrigin: performance.timeOrigin,
      sequence,
      entries: entries.map((entry) => ({
        name: entry.name,
        entryType: entry.entryType,
        startTime: entry.startTime,
        duration: entry.duration,
        detail: entry.detail,
      })),
    };
  }, { marks: TRANSCRIPT_MARKS, chatId });
}

async function readMainTimeline(application) {
  return application.evaluate(() => ({
    timeOrigin: performance.timeOrigin,
    entries: ["zeros:main:process-start", "zeros:main:window-shown"].flatMap((name) =>
      performance.getEntriesByName(name).filter((entry) => entry.entryType === "mark").map((entry) => ({
        name: entry.name,
        entryType: entry.entryType,
        startTime: entry.startTime,
        detail: entry.detail,
      })),
    ),
  }));
}

export function snapshotStartupTimelines(renderer, main, startupWitnessObserved) {
  const copyEntry = (entry) => entry.detail && typeof entry.detail === "object"
    ? { ...entry, detail: { ...entry.detail } }
    : { ...entry };
  return {
    renderer: { ...renderer, entries: renderer.entries.map(copyEntry) },
    main: { ...main, entries: main.entries.map(copyEntry) },
    startupWitnessObserved,
  };
}

export function deriveRun(launchRequestEpochMs, renderer, main, switchSamples, expectedChatId, startupWitnessObserved = true) {
  const sequence = renderer.sequence;
  const rendererBoot = markFor(renderer.entries, TRANSCRIPT_MARKS.rendererBoot);
  const cachePaint = markFor(renderer.entries, TRANSCRIPT_MARKS.cachePaint, expectedChatId);
  const bridgeReady = markFor(renderer.entries, TRANSCRIPT_MARKS.bridgeReady, expectedChatId);
  const authoritativeWindow = markFor(renderer.entries, TRANSCRIPT_MARKS.authoritativeWindow, expectedChatId);
  const firstVisiblePaint = markFor(renderer.entries, TRANSCRIPT_MARKS.firstVisiblePaint, expectedChatId);
  const authoritativePaint = markFor(renderer.entries, TRANSCRIPT_MARKS.authoritativePaint, expectedChatId);
  const processStart = markFor(main.entries, MAIN_MARKS[0]);
  const windowShown = markFor(main.entries, MAIN_MARKS[1]);
  const atRendererEpoch = (entry) => epochFor(entry, renderer.timeOrigin);
  const atMainEpoch = (entry) => epochFor(entry, main.timeOrigin);
  const t = {
    launchRequest: launchRequestEpochMs,
    processStart: atMainEpoch(processStart),
    windowShown: atMainEpoch(windowShown),
    rendererBoot: atRendererEpoch(rendererBoot),
    cachePaint: atRendererEpoch(cachePaint),
    bridgeReady: atRendererEpoch(bridgeReady),
    authoritativeWindow: atRendererEpoch(authoritativeWindow),
    firstVisiblePaint: atRendererEpoch(firstVisiblePaint),
    authoritativePaint: atRendererEpoch(authoritativePaint),
  };
  const scanDetails = renderer.entries
    .filter((entry) => entry.name === TRANSCRIPT_MARKS.paintProbeOverhead)
    .map((entry) => entry.detail ?? {});
  const expectedChatScanDetails = scanDetails.filter((detail) =>
    detail.chatId === expectedChatId && detail.switchSequence == null,
  );
  const expectedChatScanMs = expectedChatScanDetails.reduce((total, detail) => total + (Number(detail.scanMs) || 0), 0);
  const rendererMeasure = renderer.entries.find((entry) =>
    entry.name === TRANSCRIPT_MARKS.rendererToAuthoritativePaint && entry.entryType === "measure" &&
    entry.detail?.chatId === expectedChatId,
  );
  const metrics = {
    launchRequestToProcessStartMs: elapsed(t.processStart, t.launchRequest),
    processStartToWindowShownMs: elapsed(t.windowShown, t.processStart),
    processStartToRendererBootMs: elapsed(t.rendererBoot, t.processStart),
    windowShownToRendererBootMs: elapsed(t.rendererBoot, t.windowShown),
    rendererBootToCachePaintMs: elapsed(t.cachePaint, t.rendererBoot),
    rendererBootToBridgeReadyMs: elapsed(t.bridgeReady, t.rendererBoot),
    bridgeReadyToAuthoritativeWindowMs: elapsed(t.authoritativeWindow, t.bridgeReady),
    authoritativeWindowToAuthoritativePaintMs: elapsed(t.authoritativePaint, t.authoritativeWindow),
    rendererBootToAuthoritativeWindowMs: elapsed(t.authoritativeWindow, t.rendererBoot),
    rendererBootToFirstVisiblePaintMs: elapsed(t.firstVisiblePaint, t.rendererBoot),
    rendererBootToAuthoritativePaintMs: rendererMeasure?.duration ?? elapsed(t.authoritativePaint, t.rendererBoot),
    processStartToFirstVisiblePaintMs: elapsed(t.firstVisiblePaint, t.processStart),
    processStartToAuthoritativePaintMs: elapsed(t.authoritativePaint, t.processStart),
    processStartToCachePaintMs: elapsed(t.cachePaint, t.processStart),
    processStartToBridgeReadyMs: elapsed(t.bridgeReady, t.processStart),
    processStartToAuthoritativeWindowMs: elapsed(t.authoritativeWindow, t.processStart),
    launchRequestToRendererBootMs: elapsed(t.rendererBoot, t.launchRequest),
    launchRequestToCachePaintMs: elapsed(t.cachePaint, t.launchRequest),
    launchRequestToBridgeReadyMs: elapsed(t.bridgeReady, t.launchRequest),
    launchRequestToAuthoritativeWindowMs: elapsed(t.authoritativeWindow, t.launchRequest),
    launchRequestToFirstVisiblePaintMs: elapsed(t.firstVisiblePaint, t.launchRequest),
    launchRequestToAuthoritativePaintMs: elapsed(t.authoritativePaint, t.launchRequest),
    rendererCacheBridgeIntervalIntersectionMs: commonStartIntervalIntersectionMs(t.cachePaint, t.bridgeReady, t.rendererBoot),
    paintProbeScanMs: expectedChatScanDetails.length ? expectedChatScanMs : null,
  };
  const reportedMetrics = startupWitnessObserved
    ? metrics
    : Object.fromEntries(Object.keys(metrics).map((name) => [name, null]));
  const overhead = summarizePaintProbeOverhead(scanDetails);
  return {
    metrics: reportedMetrics,
    timestampsEpochMs: t,
    rendererTimeOriginEpochMs: renderer.timeOrigin,
    mainTimeOriginEpochMs: main.timeOrigin,
    rendererRunSequence: sequence,
    firstVisiblePaintSource: startupWitnessObserved ? firstVisiblePaint?.detail?.source ?? null : null,
    witness: "dom-frame-after-two-raf-not-compositor-or-optical",
    paintProbeOverhead: overhead,
    switchSamples,
    raw: { rendererMarks: renderer.entries, mainMarks: main.entries },
  };
}

export async function measureSwitch(page, target, timeoutMs) {
  const selector = target.kind === "chat"
    ? `[data-chat-tab="true"][data-chat-id="${target.id}"]`
    : `[data-workspace-tab="true"][data-workspace-id="${target.id}"]`;
  const locator = page.locator(selector).first();
  const missing = {
    targetKind: target.kind,
    targetId: target.id,
    switchSequence: null,
    clickEpochMs: null,
    frameEpochMs: null,
    clickToDestinationFrameMs: null,
    source: null,
    witness: "dom-frame",
  };
  if (await locator.count() === 0) return { ...missing, status: "target-unavailable" };
  const navigation = await readNavigationState(page, timeoutMs);
  const activeId = target.kind === "chat" ? navigation.chatId : navigation.workspaceId;
  if (activeId === target.id) return { ...missing, status: "target-already-active" };
  const before = await page.evaluate((name) => performance.getEntriesByName(name).length, TRANSCRIPT_MARKS.switchClick);
  try {
    await locator.click({ timeout: timeoutMs });
  } catch {
    return { ...missing, status: "target-not-clickable" };
  }
  try {
    await page.waitForFunction(({ name, before }) => performance.getEntriesByName(name).length > before,
      { name: TRANSCRIPT_MARKS.switchClick, before }, { timeout: timeoutMs });
  } catch {
    return { ...missing, status: "click-not-observed" };
  }
  const click = await page.evaluate(({ name, before }) => {
    const entries = performance.getEntriesByName(name);
    const entry = entries[before];
    return entry ? { sequence: entry.detail?.switchSequence, epochMs: entry.detail?.epochMs } : null;
  }, { name: TRANSCRIPT_MARKS.switchClick, before });
  if (!click?.sequence) return { ...missing, status: "click-mark-incomplete" };
  try {
    await page.waitForFunction(({ name, sequence }) => performance.getEntriesByName(name).some((entry) =>
      entry.detail?.switchSequence === sequence),
    { name: TRANSCRIPT_MARKS.switchDestinationFrame, sequence: click.sequence }, { timeout: timeoutMs });
  } catch {
    return { ...missing, switchSequence: click.sequence, clickEpochMs: click.epochMs ?? null, status: "destination-frame-missing" };
  }
  return page.evaluate(({ name, sequence, target, clickEpochMs }) => {
    const entry = performance.getEntriesByName(name).find((candidate) => candidate.detail?.switchSequence === sequence);
    const frameEpochMs = entry?.detail?.epochMs ?? null;
    return {
      targetKind: target.kind,
      targetId: target.id,
      switchSequence: sequence,
      clickEpochMs: clickEpochMs,
      frameEpochMs,
      clickToDestinationFrameMs: frameEpochMs === null || clickEpochMs === null ? null : frameEpochMs - clickEpochMs,
      source: entry?.detail?.source ?? null,
      witness: entry?.detail?.witness ?? null,
      status: entry && frameEpochMs !== null ? "observed" : "destination-frame-incomplete",
    };
  }, { name: TRANSCRIPT_MARKS.switchDestinationFrame, sequence: click.sequence, target, clickEpochMs: click.epochMs });
}

async function readNavigationState(page, timeoutMs) {
  try {
    await page.waitForFunction(() => typeof window.__ZEROS_TRANSCRIPT_BENCHMARK_NAVIGATION__ === "function",
      null, { timeout: timeoutMs });
  } catch {
    throw new Error("Benchmark navigation state is unavailable from the renderer store");
  }
  const state = await page.evaluate(() => window.__ZEROS_TRANSCRIPT_BENCHMARK_NAVIGATION__());
  if (!state || (state.workspaceId !== null && typeof state.workspaceId !== "string") ||
      (state.chatId !== null && typeof state.chatId !== "string")) {
    throw new Error("Benchmark navigation state is invalid");
  }
  return state;
}

async function restoreTabByStoreState(page, selector, label, expected, verifyChat, timeoutMs) {
  const current = await readNavigationState(page, timeoutMs);
  if (current.workspaceId === expected.workspaceId && (!verifyChat || current.chatId === expected.chatId)) return;
  const tab = page.locator(selector).first();
  if (await tab.count() === 0) {
    throw new Error(`Expected ${label} tab is unavailable; cannot restore the cold-run starting profile state`);
  }
  await tab.click({ timeout: timeoutMs });
  try {
    await page.waitForFunction(
      ({ workspaceId, chatId, verifyChat }) => {
        const read = window.__ZEROS_TRANSCRIPT_BENCHMARK_NAVIGATION__;
        if (typeof read !== "function") return false;
        const state = read();
        return state.workspaceId === workspaceId && (!verifyChat || state.chatId === chatId);
      },
      { workspaceId: expected.workspaceId, chatId: expected.chatId, verifyChat },
      { timeout: timeoutMs },
    );
  } catch {
    throw new Error(`Could not verify expected ${label} selection from renderer store after restore click`);
  }
}

export async function restoreExpectedLocation(page, options) {
  const expected = { workspaceId: options.expectedWorkspaceId, chatId: options.expectedChatId };
  await restoreTabByStoreState(
    page,
    `[data-workspace-tab="true"][data-workspace-id="${options.expectedWorkspaceId}"]`,
    "workspace",
    expected,
    false,
    options.timeoutMs,
  );
  await restoreTabByStoreState(
    page,
    `[data-chat-tab="true"][data-chat-id="${options.expectedChatId}"]`,
    "chat",
    expected,
    true,
    options.timeoutMs,
  );
  const restored = await readNavigationState(page, options.timeoutMs);
  if (restored.workspaceId !== expected.workspaceId || restored.chatId !== expected.chatId) {
    throw new Error("Renderer store did not return to the expected workspace and chat");
  }
}

async function measureRun(options, inputs) {
  const launchStart = performance.now();
  const launchRequestEpochMs = performance.timeOrigin + launchStart;
  const monotonicStart = process.hrtime.bigint();
  let application;
  try {
    application = await electron.launch({
      executablePath: inputs.executable,
      args: [...options.appArgs, "--zeros-transcript-paint-benchmark"],
      env: { ...process.env, ZEROS_DATA_DIR: inputs.dataDir },
      timeout: options.timeoutMs,
    });
    const page = await application.firstWindow();
    let authoritativePaintObserved = false;
    try {
      await page.waitForFunction((chatId) => Array.from(document.querySelectorAll(
        ".zeros-agent-messages[data-local-transcript-benchmark-chat-id]",
      )).some((root) => root.getAttribute("data-local-transcript-benchmark-chat-id") === chatId &&
        root.getAttribute("data-local-transcript-benchmark-active") === "true" &&
        root.getAttribute("data-local-transcript-paint") === "authoritative"),
      options.expectedChatId, { timeout: options.timeoutMs });
      authoritativePaintObserved = true;
    } catch {
      authoritativePaintObserved = false;
    }
    const observedToPaintMs = authoritativePaintObserved
      ? Number(process.hrtime.bigint() - monotonicStart) / 1e6
      : null;
    const [rendererAtStartup, mainAtStartup] = await Promise.all([
      readRendererTimeline(page, options.expectedChatId),
      readMainTimeline(application),
    ]);
    const startupProbeEventCount = rendererAtStartup.entries.filter(
      (entry) => entry.name === TRANSCRIPT_MARKS.paintProbeOverhead,
    ).length;
    const startupSnapshot = snapshotStartupTimelines(
      rendererAtStartup,
      mainAtStartup,
      authoritativePaintObserved,
    );
    const { renderer, main } = startupSnapshot;
    const switchSamples = [];
    for (const target of options.switchTargets) {
      switchSamples.push(await measureSwitch(page, target, options.timeoutMs));
    }
    const rendererAfterSwitches = await readRendererTimeline(page, options.expectedChatId);
    const switchProbeDetails = rendererAfterSwitches.entries
      .filter((entry) => entry.name === TRANSCRIPT_MARKS.paintProbeOverhead)
      .slice(startupProbeEventCount)
      .map((entry) => entry.detail ?? {});
    await restoreExpectedLocation(page, options);
    const scrollBack = options.scrollBackStepPx
      ? await measureScrollBack(page, options.expectedChatId, options.scrollBackStepPx, options.timeoutMs)
      : null;
    const result = deriveRun(
      launchRequestEpochMs,
      renderer,
      main,
      switchSamples,
      options.expectedChatId,
      startupSnapshot.startupWitnessObserved,
    );
    result.switchPaintProbeOverhead = summarizePaintProbeOverhead(switchProbeDetails);
    result.metrics.hostObservedLaunchToAuthoritativePaintMs = observedToPaintMs;
    result.authoritativePaintObserved = authoritativePaintObserved;
    result.hostTimeOriginEpochMs = performance.timeOrigin;
    if (scrollBack) result.scrollBack = scrollBack;
    return result;
  } finally {
    await application?.close();
  }
}

async function main() {
  const options = parseBenchmarkOptions(process.argv.slice(2));
  if (options.help) {
    console.log("Pass a persistent, isolated, already-seeded Local data root. Each process restart preserves the supplied directory.");
    console.log("Copy userData and the full active sessionData profile under <data-root>/electron as documented in scripts/benchmark-local-transcript-paint.md.");
    return;
  }
  const inputs = await verifyInputs(options);
  const runs = [];
  for (let index = 0; index < options.runs; index += 1) {
    const result = await measureRun(options, inputs);
    runs.push(result);
    console.log(JSON.stringify({
      run: index + 1,
      expectedChatId: options.expectedChatId,
      expectedWorkspaceId: options.expectedWorkspaceId,
      sourceRevision: options.sourceRevision,
      buildLabel: options.buildLabel,
      dataDirClearedByHarness: false,
      appMayWriteToDataDir: true,
      ...result,
    }));
  }
  const switchSamples = runs.flatMap((run) => run.switchSamples);
  const switchSummaries = summarizeSwitchSamples(switchSamples);
  console.log(JSON.stringify({
    benchmark: "local-transcript-cold-restart",
    expectedChatId: options.expectedChatId,
    expectedWorkspaceId: options.expectedWorkspaceId,
    sourceRevision: options.sourceRevision,
    buildLabel: options.buildLabel,
    dataDirClearedByHarness: false,
    appMayWriteToDataDir: true,
    witness: "dom-frame-after-two-raf-not-compositor-or-optical",
    stageRule: "Stage intervals may intersect; never sum their durations. Missing timestamps and spans remain null.",
    runs: summarizeBenchmarkRuns(runs.map((run) => run.metrics)),
    switchSamples,
    switchSummaries,
    ...(options.scrollBackStepPx ? { scrollBack: summarizeScrollBackSamples(runs.map((run) => run.scrollBack)) } : {}),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
