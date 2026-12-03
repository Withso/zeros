import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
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
    else throw new Error(`Unknown option: ${flag}`);
  }
  if (options.help) return options;
  if (!options.executable || !options.dataDir || !options.expectedChatId || !options.expectedWorkspaceId || !options.sourceRevision || !options.buildLabel) {
    throw new Error("Usage: node scripts/benchmark-local-transcript-paint.mjs --executable <Electron app binary> --data-dir <existing isolated profile> --expected-chat-id <opaque chat id> --expected-workspace-id <opaque workspace id> --source-revision <sha> --build-label <label> [--runs 5] [--switch-chat-id <id>] [--switch-workspace-id <id>]");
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

async function verifyInputs(options) {
  const executable = path.resolve(options.executable);
  const dataDir = path.resolve(options.dataDir);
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

export function deriveRun(launchRequestEpochMs, renderer, main, switchSamples, expectedChatId) {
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
  const scanMs = scanDetails.reduce((total, detail) => total + (Number(detail.scanMs) || 0), 0);
  const expectedChatScanDetails = scanDetails.filter((detail) => detail.chatId === expectedChatId);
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
  const overhead = scanDetails.length ? {
    events: scanDetails.length,
    retiredObservers: scanDetails.filter((item) => item.observerRetired === true).length,
    completedWitnesses: scanDetails.filter((item) => item.completed === true).length,
    scans: scanDetails.reduce((total, item) => total + (Number(item.scanCount) || 0), 0),
    rowsScanned: scanDetails.reduce((total, item) => total + (Number(item.rowsScanned) || 0), 0),
    scanMs,
    observerCallbacks: scanDetails.reduce((total, item) => total + (Number(item.observerCallbacks) || 0), 0),
    scheduleCalls: scanDetails.reduce((total, item) => total + (Number(item.scheduleCalls) || 0), 0),
    observerEvents: scanDetails,
  } : null;
  return {
    metrics,
    timestampsEpochMs: t,
    rendererTimeOriginEpochMs: renderer.timeOrigin,
    mainTimeOriginEpochMs: main.timeOrigin,
    rendererRunSequence: sequence,
    firstVisiblePaintSource: firstVisiblePaint?.detail?.source ?? null,
    witness: "dom-frame-after-two-raf-not-compositor-or-optical",
    paintProbeOverhead: overhead,
    switchSamples,
    raw: { rendererMarks: renderer.entries, mainMarks: main.entries },
  };
}

async function measureSwitch(page, target, timeoutMs) {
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
  if (await locator.getAttribute("data-active") === "true") return { ...missing, status: "target-already-active" };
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

export async function restoreExpectedLocation(page, options, switchTo = measureSwitch) {
  const expectedWorkspace = page.locator(
    `[data-workspace-tab="true"][data-workspace-id="${options.expectedWorkspaceId}"]`,
  ).first();
  if (await expectedWorkspace.count() === 0) {
    throw new Error("Expected workspace tab is unavailable; cannot restore the cold-run starting profile state");
  }
  if (await expectedWorkspace.getAttribute("data-active") !== "true") {
    const result = await switchTo(page, { kind: "workspace", id: options.expectedWorkspaceId }, options.timeoutMs);
    if (result.status !== "observed") {
      throw new Error(`Could not restore expected workspace after switch: ${result.status}`);
    }
  }

  const expectedChat = page.locator(
    `[data-chat-tab="true"][data-chat-id="${options.expectedChatId}"]`,
  ).first();
  if (await expectedChat.count() === 0) {
    throw new Error("Expected chat tab is unavailable; cannot restore the cold-run starting profile state");
  }
  if (await expectedChat.getAttribute("data-active") !== "true") {
    const result = await switchTo(page, { kind: "chat", id: options.expectedChatId }, options.timeoutMs);
    if (result.status !== "observed") {
      throw new Error(`Could not restore expected chat after switch: ${result.status}`);
    }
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
    const switchSamples = [];
    for (const target of options.switchTargets) {
      switchSamples.push(await measureSwitch(page, target, options.timeoutMs));
    }
    await restoreExpectedLocation(page, options);
    const [renderer, main] = await Promise.all([
      readRendererTimeline(page, options.expectedChatId),
      readMainTimeline(application),
    ]);
    const result = deriveRun(launchRequestEpochMs, renderer, main, switchSamples, options.expectedChatId);
    result.metrics.hostObservedLaunchToAuthoritativePaintMs = observedToPaintMs;
    result.authoritativePaintObserved = authoritativePaintObserved;
    result.hostTimeOriginEpochMs = performance.timeOrigin;
    return result;
  } finally {
    await application?.close();
  }
}

async function main() {
  const options = parseBenchmarkOptions(process.argv.slice(2));
  if (options.help) {
    console.log("Pass a persistent, isolated, already-seeded Local profile. Each process restart preserves the supplied data directory.");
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
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
