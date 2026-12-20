// ============================================
// COMMAND: process_metrics_snapshot, process_diagnostics_report
// PURPOSE: Read cheap Electron metrics or a full process tree on demand, and
//          build the user-initiated diagnostics copy.
// USED IN: The renderer's global resource monitor.
// ============================================

import os from "node:os";

import { app, powerMonitor, type IpcMainInvokeEvent } from "electron";

import type {
  ProcessDiagnosticsReport,
  ProcessMetricsSnapshot,
  SystemResourceState,
  SystemThermalState,
} from "../../../src/renderer/platform/process-metrics-types";
import { channel } from "../../../src/engine/runtime";
import { currentPort, getEnginePid } from "../../sidecar";
import {
  ProcessMetricsTracker,
  ProcessMetricsScanCoordinator,
  normalizeTerminalRoots,
  readAllProcessArgs,
  readFootprint,
  readProcessArgs,
  readProcessTable,
  readSystemSysctl,
  type ElectronProcessDescriptor,
  type FootprintRead,
  type ProcessArgsRow,
} from "../../process-metrics";
import { buildDiagnosticsReport } from "../../process-diagnostics";
import { normalizeWorkspaceLabels, withWorkspaceLabels } from "../../process-labels";
import { processResourceHistory } from "../../process-resource-history";
import { rendererProcessOwners } from "../../renderer-process-owners";
import { RendererMemorySteps } from "../../renderer-memory-steps";
import { procmemLine, settleWithin, startMemorySeries, type ProcmemExtra } from "../../memory-series";
import { RENDERER_MEMORY_COUNTS_REQUEST_EVENT } from "../../../shared/renderer-memory";
import { emitEvent, getMainWindow } from "../events";
import { scrubbedRecentTail } from "./logs";

interface MetricsRequest {
  terminalPids: number[];
  terminalRootsKnown: boolean;
  detail: boolean;
}

/** `top -l 1` costs ~0.4 s of CPU, so an open inspector refreshes its footprint
 * at most this often. Copy and sparse history own separate explicit reads. */
const FOOTPRINT_REFRESH_MS = 10_000;
const SYSTEM_REFRESH_MS = 5_000;
/** CPU in the diagnostics report is measured over this window. */
const REPORT_CPU_WINDOW_MS = 1_000;
const METRICS_LOG_INTERVAL_MS = 10 * 60_000;
/** Memory lines reuse a footprint read this recent instead of running `top` again. */
const FOOTPRINT_REUSE_MS = 30_000;
/** A stuck `process.getProcessMemoryInfo()` costs one line its main split, never the series. */
const OWN_MEMORY_WAIT_MS = 5_000;

const tracker = new ProcessMetricsTracker();
// A lightweight caller cannot advance a detailed scan's CPU baseline, evict
// its argv identities, or change the terminal-ownership key of its flight.
const electronTracker = new ProcessMetricsTracker();
let lastMetricsLogAt: number | null = null;
let metricsLogTimer: ReturnType<typeof setTimeout> | null = null;
let metricsLogging = false;
let metricsLoggingGeneration = 0;
let cancelHistoryWait: (() => void) | null = null;
let footprint: FootprintRead | null = null;
let footprintRead: Promise<void> | null = null;
let system: SystemResourceState | null = null;
let systemRead: Promise<void> | null = null;

function parseRequest(args: Record<string, unknown>): MetricsRequest {
  return {
    ...normalizeTerminalRoots(args.terminalPids, args.terminalRootsKnown),
    detail: args.detail === true,
  };
}

const rendererMemory = new RendererMemorySteps({
  request: request => emitEvent(RENDERER_MEMORY_COUNTS_REQUEST_EVENT, request),
  log: line => { try { console.log(line); } catch { /* Closed log sink. */ } },
  footprint: async pid => { await recentFootprint(); return recentFootprintRead()?.bytesByPid.get(pid); },
});

type AppMetrics = ReturnType<typeof app.getAppMetrics>;
/** The main window's renderer, with its working set and peak in bytes. */
function mainRendererMemory(metrics: AppMetrics): [pid: number | null, workingSetBytes?: number, peakBytes?: number] {
  const owners = rendererProcessOwners.ownersByPid();
  const metric = metrics.find(metric => owners.get(metric.pid)?.split(", ").includes("Main window"));
  const bytes = (kb: unknown) => (typeof kb === "number" ? kb * 1024 : undefined);
  return [metric?.pid ?? null, bytes(metric?.memory?.workingSetSize), bytes(metric?.memory?.peakWorkingSetSize)];
}

function electronDescriptors(log = true): ElectronProcessDescriptor[] {
  const owners = rendererProcessOwners.ownersByPid();
  const metrics = app.getAppMetrics();
  if (log) logElectronMetrics(metrics);
  rendererMemory.observe(...mainRendererMemory(metrics));
  return metrics.map((metric) => {
    const workingSetKb = metric.memory?.workingSetSize;
    return {
      pid: metric.pid,
      type: metric.type,
      name: metric.name,
      serviceName: metric.serviceName,
      creationTime: metric.creationTime,
      rendererOwner: owners.get(metric.pid),
      ...(typeof workingSetKb === "number"
        ? { workingSetBytes: workingSetKb * 1024 }
        : {}),
      ...(typeof metric.cpu?.percentCPUUsage === "number"
        ? { cpuPercent: metric.cpu.percentCPUUsage }
        : {}),
    };
  });
}

function logElectronMetrics(metrics: AppMetrics): void {
  // Explicit observations and the memory series share one deadline.
  const now = Date.now();
  if (lastMetricsLogAt == null || now - lastMetricsLogAt >= METRICS_LOG_INTERVAL_MS) {
    logProcmem(metrics, { footprintByPid: recentFootprintRead()?.bytesByPid });
  }
}

function logProcmem(metrics: AppMetrics, extra: ProcmemExtra): void {
  lastMetricsLogAt = Date.now();
  try {
    console.log(procmemLine(metrics, extra));
  } catch {
    // A closed log sink cannot turn a usable observation into an IPC error.
  }
}

function recentFootprintRead(): FootprintRead | undefined {
  return footprint && Date.now() - footprint.readAt < FOOTPRINT_REUSE_MS ? footprint : undefined;
}

function recentFootprint(): Promise<void> {
  return recentFootprintRead() ? Promise.resolve() : refreshFootprint();
}

/** One footprint read per tick, shared by both lines; a failed read leaves the measurement out of both. */
async function memorySeriesTick(active: () => boolean): Promise<void> {
  await recentFootprint();
  if (!active()) return;
  const read = recentFootprintRead();
  // Kilobytes. Electron offers this split only for the calling process.
  const own = await settleWithin(Promise.resolve().then(() => process.getProcessMemoryInfo()), OWN_MEMORY_WAIT_MS);
  if (!active()) return;
  const metrics = app.getAppMetrics();
  logProcmem(metrics, {
    footprintByPid: read?.bytesByPid,
    ...(own ? { mainPrivateBytes: own.private * 1024, mainSharedBytes: own.shared * 1024 } : {}),
    reason: "periodic",
  });
  const [pid, workingSetBytes, peakBytes] = mainRendererMemory(metrics);
  await rendererMemory.sample(pid, workingSetBytes, peakBytes, pid === null ? undefined : read?.bytesByPid.get(pid));
}

/** Start after app ready: `[Zeros procmem]` and `[Zeros rendermem]` every five minutes whether or not the window is
 * shown, alongside the step trigger. The renderer only answers with counts and keeps no timer. */
export function startMemorySeriesLogging(): () => void {
  const stop = startMemorySeries(memorySeriesTick);
  return () => { stop(); rendererMemory.cancel(); };
}

function scheduleMetricsLog(delay = METRICS_LOG_INTERVAL_MS): void {
  if (!metricsLogging) return;
  if (metricsLogTimer) clearTimeout(metricsLogTimer);
  metricsLogTimer = setTimeout(() => {
    metricsLogTimer = null;
    const generation = metricsLoggingGeneration;
    void recordResourceHistory(generation).catch(() => {
      // Error objects from native commands can carry argv/output. Record only
      // a closed failure label, and retry at the ordinary sparse interval.
      if (metricsLogging && generation === metricsLoggingGeneration) {
        try { console.log("[Zeros resources] observation unavailable"); } catch { /* Closed log sink. */ }
      }
    }).finally(() => {
      if (metricsLogging && generation === metricsLoggingGeneration) scheduleMetricsLog();
    });
  }, delay);
  metricsLogTimer.unref?.();
}

/** Start after app ready. One bounded full-tree observation every ten minutes
 * covers the engine, providers and PTY children even with the inspector closed.
 * Ordinary summary reads still launch no processes. */
export function startProcessMetricsLogging(): () => void {
  if (!metricsLogging) {
    metricsLogging = true;
    metricsLoggingGeneration++;
    scheduleMetricsLog();
  }
  return () => {
    metricsLogging = false;
    metricsLoggingGeneration++;
    if (metricsLogTimer) clearTimeout(metricsLogTimer);
    metricsLogTimer = null;
    cancelHistoryWait?.();
  };
}

function logResourceHistory(snapshot: ProcessMetricsSnapshot, source: ProcessMetricsTracker, reason: "periodic" | "copy"): void {
  try {
    for (const line of processResourceHistory(snapshot, source.sampledRows(), reason)) console.log(line);
  } catch {
    // Diagnostics cannot interrupt the app when its output sink closes.
  }
}

async function recordResourceHistory(generation: number): Promise<void> {
  const current = () => metricsLogging && generation === metricsLoggingGeneration;
  // This short CPU window must not advance an open inspector's baseline or
  // overwrite its terminal ownership. Use cumulative OS CPU clocks so other
  // getAppMetrics readers cannot change this window's denominator.
  const history = new ProcessMetricsTracker();
  const request = () => ({ detail: false, terminalPids: [], terminalRootsKnown: false });
  await sample(request, history, true);
  if (!current()) return;
  await Promise.all([refreshFootprint(), refreshSystem()]);
  if (!current()) return;
  const elapsed = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => { cancelHistoryWait = null; resolve(true); }, REPORT_CPU_WINDOW_MS);
    timer.unref?.();
    cancelHistoryWait = () => { clearTimeout(timer); cancelHistoryWait = null; resolve(false); };
  });
  if (!elapsed || !current()) return;
  const snapshot = await sample(request, history, true);
  if (current()) logResourceHistory(snapshot, history, "periodic");
}

function thermalState(): SystemThermalState | null {
  try {
    const state = powerMonitor.getCurrentThermalState?.();
    return state === "nominal" ||
      state === "fair" ||
      state === "serious" ||
      state === "critical"
      ? state
      : null;
  } catch {
    return null;
  }
}

function refreshFootprint(): Promise<void> {
  footprintRead ??= readFootprint()
    .then((read) => {
      if (read) footprint = read;
    })
    .catch(() => {
      // Keep the previous read; the snapshot falls back to resident size once
      // it ages out.
    })
    .finally(() => {
      footprintRead = null;
    });
  return footprintRead;
}

function refreshSystem(): Promise<void> {
  systemRead ??= readSystemSysctl()
    .catch(() => null)
    .then((memory) => {
      const load = os.loadavg();
      system = {
        sampledAt: Date.now(),
        memoryPressure: memory?.memoryPressure ?? null,
        memoryFreePercent: memory?.memoryFreePercent ?? null,
        swapUsedBytes: memory?.swapUsedBytes ?? null,
        swapTotalBytes: memory?.swapTotalBytes ?? null,
        loadAverage:
          load.length === 3 && load.every(Number.isFinite)
            ? [load[0], load[1], load[2]]
            : null,
        thermalState: thermalState(),
      };
    })
    .finally(() => {
      systemRead = null;
    });
  return systemRead;
}

function logicalCpuCount(): number {
  return typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : os.cpus().length;
}

function systemMemoryBytes(): number {
  try {
    return process.getSystemMemoryInfo().total * 1024;
  } catch {
    return os.totalmem();
  }
}

/** Summary callers only need the Electron-owned processes. Full descendant
 * accounting, terminal exclusion and OS context require an explicit detail
 * request; never imply that the lightweight sample proves terminal ownership. */
function sampleElectron(): ProcessMetricsSnapshot {
  return electronTracker.capture({
    sampledAt: Date.now(), scanDurationMs: 0,
    appPid: process.pid, enginePid: null, samplerPid: null,
    logicalCpuCount: logicalCpuCount(), systemMemoryBytes: systemMemoryBytes(),
    terminalPids: [], terminalRootsKnown: false,
    rows: [], electronProcesses: electronDescriptors(), appExecutable: process.execPath,
  });
}

async function sample(
  latestRequest: () => MetricsRequest,
  sampleTracker = tracker,
  ownsCpuWindow = false,
): Promise<ProcessMetricsSnapshot> {
  const table = await readProcessTable();
  const sampledAt = Date.now();
  const request = latestRequest();
  const electronProcesses = electronDescriptors(!ownsCpuWindow).map(descriptor => ownsCpuWindow
    ? { ...descriptor, cpuPercent: undefined } : descriptor);
  const base = {
    rows: table.rows,
    appPid: process.pid,
    electronProcesses,
    samplerPid: table.samplerPid,
  };
  // argv is read only for Zeros-tree identities that have none yet, so a
  // steady tree costs no extra process after the first sample.
  const missing = sampleTracker.missingArgPids(base);
  if (missing.length > 0) {
    let read: ProcessArgsRow[] = [];
    try {
      read = await readProcessArgs(missing);
    } catch {
      // Labels fall back to executable names for this sample.
    }
    const wanted = new Set(missing);
    const returned = new Set(
      read.map((row) => `${row.pid}\u0000${row.startKey}`),
    );
    // A process ps did not describe (it exited, or its PID was reused between
    // the two reads) keeps its executable label rather than being re-read on
    // every sample; the tracker prunes the entry once that identity is gone.
    const placeholders = table.rows
      .filter(
        (row) =>
          wanted.has(row.pid) &&
          !returned.has(`${row.pid}\u0000${row.startKey}`),
      )
      .map((row) => ({ pid: row.pid, startKey: row.startKey, args: "" }));
    sampleTracker.recordArgs([...read, ...placeholders]);
  }
  if (!ownsCpuWindow && (!system || sampledAt - system.sampledAt >= SYSTEM_REFRESH_MS)) {
    if (system) void refreshSystem();
    else await refreshSystem();
  }
  if (
    !ownsCpuWindow && request.detail &&
    (!footprint || sampledAt - footprint.readAt >= FOOTPRINT_REFRESH_MS)
  )
    void refreshFootprint();

  return sampleTracker.capture({
    sampledAt,
    scanDurationMs: table.durationMs,
    appPid: process.pid,
    enginePid: getEnginePid(),
    samplerPid: table.samplerPid,
    logicalCpuCount: logicalCpuCount(),
    systemMemoryBytes: systemMemoryBytes(),
    terminalPids: request.terminalPids,
    terminalRootsKnown: request.terminalRootsKnown,
    rows: table.rows,
    electronProcesses,
    appExecutable: process.execPath,
    footprint,
    system,
  });
}

// One app-global key has one in-flight OS scan. A second window/request updates
// the ownership input consumed when that scan settles instead of spawning a
// competing ps process or advancing the CPU baseline twice.
const coordinator = new ProcessMetricsScanCoordinator<
  MetricsRequest,
  ProcessMetricsSnapshot
>({ terminalPids: [], terminalRootsKnown: false, detail: true }, sample);

/** The main window's answer to a step or periodic request: counts only, logged once as `[Zeros rendermem]`. */
export function rendererMemoryReport(args: Record<string, unknown>, event: IpcMainInvokeEvent): boolean {
  const window = getMainWindow();
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false;
  return rendererMemory.report(args.step, args.counts, args.id);
}

/** Workspace labels are applied after sampling, so they never change a scan's
 * CPU baseline or its shared-flight key. */
function withWorkspaces(snapshot: ProcessMetricsSnapshot, args: Record<string, unknown>): ProcessMetricsSnapshot {
  const labels = normalizeWorkspaceLabels(args.processWorkspaces);
  return labels.size === 0 ? snapshot : { ...snapshot, processes: [...withWorkspaceLabels(snapshot.processes, labels)] };
}

export async function processMetricsSnapshot(
  args: Record<string, unknown>,
): Promise<ProcessMetricsSnapshot> {
  const request = parseRequest(args);
  return withWorkspaces(await (request.detail ? coordinator.request(request) : sampleElectron()), args);
}

/** The Resources popover's Copy: a fresh footprint read and sample, Mac
 * context, scrubbed command lines and the scrubbed recent log tail. */
export async function processDiagnosticsReport(
  args: Record<string, unknown>,
): Promise<ProcessDiagnosticsReport> {
  const request = { ...parseRequest(args), detail: true };
  // Measure CPU over a full report window rather than whatever gap remains
  // since the popover's last sample. Its next poll must not shorten this
  // window or borrow the copy's ownership, and the copy must not advance the
  // inspector's baseline. Use cumulative OS clocks for every owned process.
  const reportTracker = new ProcessMetricsTracker();
  await Promise.all([
    refreshFootprint(),
    refreshSystem(),
    sample(() => request, reportTracker, true),
  ]);
  await new Promise((resolve) => setTimeout(resolve, REPORT_CPU_WINDOW_MS));
  const sampled = await sample(() => request, reportTracker, true);
  logResourceHistory(sampled, reportTracker, "copy");
  const snapshot = withWorkspaces(sampled, args);
  let allArgs: ProcessArgsRow[] = [];
  try {
    allArgs = await readAllProcessArgs();
  } catch {
    // Detached-process detection falls back to executable paths.
  }
  const logs = scrubbedRecentTail();
  const versions = process.versions as NodeJS.ProcessVersions & {
    electron?: string;
    chrome?: string;
  };
  let osVersion = os.release();
  try {
    osVersion = process.getSystemVersion();
  } catch {
    // Older runtimes only expose the kernel release.
  }
  let onBattery: boolean | null = null;
  try {
    onBattery = powerMonitor.isOnBatteryPower();
  } catch {
    onBattery = null;
  }
  const text = buildDiagnosticsReport({
    generatedAt: Date.now(),
    app: {
      name: app.getName(),
      version: app.getVersion(),
      channel: channel(),
      electron: versions.electron ?? null,
      chrome: versions.chrome ?? null,
      node: versions.node ?? null,
      uptimeSeconds: process.uptime(),
      enginePid: getEnginePid(),
      enginePort: currentPort(),
    },
    host: {
      osName: process.platform === "darwin" ? "macOS" : os.type(),
      osVersion,
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model?.trim() || null,
      logicalCpus: logicalCpuCount(),
      memoryBytes: os.totalmem(),
      uptimeSeconds: os.uptime(),
      onBattery,
    },
    snapshot,
    rows: reportTracker.sampledRows(),
    argsFor: (pid, startKey) => reportTracker.argsFor(pid, startKey),
    allArgs,
    physMem: footprint?.physMem ?? null,
    cpuUsage: footprint?.cpuUsage ?? null,
    homeDirectory: os.homedir(),
    appExecutable: process.execPath,
    logs,
  });
  return { text, logCharacters: logs.length };
}
