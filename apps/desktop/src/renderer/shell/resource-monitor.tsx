// ============================================
// COMPONENT: ResourceMonitor
// PURPOSE: Internal live app memory summary and process-inspection popover.
// USED IN: AppSidebar's title band, immediately before history navigation.
// ============================================

// --- IMPORTS ---

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import {
  AppWindow,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  GitFork,
  Layers3,
  SquareTerminal,
} from "lucide-react";
import { RunStream } from "../shared/ui/loading";

import {
  processDiagnosticsReport,
  processMetricsSnapshot,
  type ProcessMetricsSnapshot,
  type ProcessResourceTotals,
  type ProcessWorkspaceLabel,
} from "../platform/process-metrics";
import { ptyProcessCensus, onPtyTerminalsChanged } from "../platform/pty";
import { useNativeRuntime } from "../platform/runtime";
import { useInternalFeatureActive } from "../features/settings/internal-features";
import {
  getActiveBridge,
  onActiveBridgeChange,
  onActiveBridgeConnected,
} from "../platform/bridge/active-bridge";
import { Button } from "../shared/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../shared/ui/primitives/popover";
import { ScrollArea } from "../shared/ui/primitives/scroll-area";
import { SkeletonLine } from "../shared/ui/primitives/skeleton";
import { Separator } from "../shared/ui/primitives/separator";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { toast } from "../shared/ui/primitives/elements";
import { copyToClipboardWithFallback } from "../shared/lib/clipboard";
import { documentIsForeground, observeForeground } from "../shared/lib/element-activity";
import {
  appendResourceTrendSample,
  buildResourceTrend,
  buildOtherAppNodes,
  buildResourceView,
  splitWorkspaceLabel,
  collectResourceNodeIds,
  copyResourceReport,
  flattenResourceView,
  formatCpuPercent,
  formatResourceMemory,
  RESOURCE_TREND_SAMPLE_INTERVAL_MS,
  RESOURCE_TREND_WINDOW_MS,
  resolveResourceScope,
  selectResourceSnapshot,
  systemSummaryParts,
  type ResourceTrend,
  type ResourceTrendMetric,
  type ResourceTrendSample,
  type ResourceSortDirection,
  type ResourceSortKey,
  type ResourceViewNode,
  type SystemSummaryTone,
} from "./resource-monitor-model";
import { Inline } from "@/renderer/shared/ui/layout/inline";

// --- CONSTANTS ---

const OPEN_SAMPLE_INTERVAL_MS = RESOURCE_TREND_SAMPLE_INTERVAL_MS;
const SUMMARY_SAMPLE_INTERVAL_MS = 5_000;
const RESOURCE_TREND_WINDOW_MINUTES = RESOURCE_TREND_WINDOW_MS / 60_000;
const RESOURCE_TREND_WINDOW_LABEL = `${RESOURCE_TREND_WINDOW_MINUTES}m ago`;
const MAX_VISIBLE_TREE_DEPTH = 8;
const MAX_RENDERED_PROCESS_ROWS = 500;

// --- TYPES ---

export type ResourceMonitorProps = {
  displayOnly?: boolean;
};

interface TerminalOwnership {
  /** Last confirmed live PTY shell roots. */
  pids: number[];
  /** False while the exact engine census is unavailable or unsettled. */
  known: boolean;
  /** Agent and terminal roots the engine placed in a numbered workspace. */
  workspaces?: ProcessWorkspaceLabel[];
}

interface ResourceSortButtonProps {
  /** Column controlled by this button. */
  sortKey: ResourceSortKey;
  /** Visible column label. */
  label: string;
  /** Currently selected sort column. */
  activeKey: ResourceSortKey;
  /** Current direction for the selected column. */
  direction: ResourceSortDirection;
  /** Column alignment within the process grid. */
  align: "start" | "end";
  /** Publishes a sort selection. */
  onSelect: (key: ResourceSortKey) => void;
}

interface ResourceProcessRowProps {
  /** Flattened view node rendered on this row. */
  node: ResourceViewNode;
  /** Bounded visual indentation in tree mode. */
  depth: number;
  /** Whether the row's descendants are currently hidden. */
  collapsed: boolean;
  /** CPU deltas are unavailable on the first/stale-baseline sample. */
  cpuReady: boolean;
  /** Toggles this node's ephemeral disclosure state. */
  onToggle: (id: string) => void;
}

// Complete class strings per tone so the UI checks can see every utility.
const SYSTEM_TONE_CLASS: Record<SystemSummaryTone, string> = {
  default: "text-fg2",
  warning: "text-yellow-text font-medium",
  critical: "text-red-text font-medium",
};

// --- HELPERS ---

function formatPeakTime(timestamp: number | null): string {
  if (timestamp == null) return "Not sampled yet";
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(timestamp);
}

function formatSampleAge(timestamp: number): string {
  const ageSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1_000));
  if (ageSeconds <= 1) return "just now";
  if (ageSeconds < 60) return `${ageSeconds}s ago`;
  const ageMinutes = Math.floor(ageSeconds / 60);
  if (ageMinutes < 60) return `${ageMinutes}m ago`;
  const ageHours = Math.floor(ageMinutes / 60);
  return `${ageHours}h ago`;
}

// --- COMPONENTS ---

const ResourceSortButton = memo(function ResourceSortButton({
  sortKey,
  label,
  activeKey,
  direction,
  align,
  onSelect,
}: ResourceSortButtonProps) {
  const active = activeKey === sortKey;
  return (
    <Button
      type="button"
      variant="ghost"
      className={align === "start" ? "w-full justify-start" : undefined}
      aria-label={`Sort by ${label}${active ? `, ${direction === "asc" ? "ascending" : "descending"}` : ""}`}
      aria-pressed={active}
      onClick={() => onSelect(sortKey)}
    >
      {label}
      {active &&
        (direction === "asc" ? (
          <ArrowUp aria-hidden="true" />
        ) : (
          <ArrowDown aria-hidden="true" />
        ))}
    </Button>
  );
});

const ResourceProcessRow = memo(function ResourceProcessRow({
  node,
  depth,
  collapsed,
  cpuReady,
  onToggle,
}: ResourceProcessRowProps) {
  const expandable = node.children.length > 0;
  const pidLabel =
    node.pids.length === 0
      ? "Aggregate app row"
      : `PID${node.pids.length === 1 ? "" : "s"} ${node.pids.join(", ")}`;
  const details = `${pidLabel} · peak CPU ${formatCpuPercent(
    node.peakCpuPercent,
  )} · peak memory ${formatResourceMemory(node.peakMemoryBytes)}`;
  const rowDetails =
    node.count > 1
      ? `${pidLabel} · current values are the aggregate of ${node.count} live processes`
      : details;
  const indent = Math.min(depth, MAX_VISIBLE_TREE_DEPTH) * 16;
  const label = splitWorkspaceLabel(node.name);

  return (
    <div
      role="row"
      aria-label={`${node.name}. ${rowDetails}`}
      aria-level={depth + 1}
      aria-expanded={expandable ? !collapsed : undefined}
      className="grid min-h-7 grid-cols-[minmax(0,1fr)_5.5rem_6.5rem] items-center gap-1 px-2"
    >
      <div
        role="gridcell"
        className="flex min-w-0 items-center gap-1"
        style={{ paddingInlineStart: indent }}
      >
        {expandable ? (
          <IconButton
            type="button"
            size="standard"
            label={`${collapsed ? "Expand" : "Collapse"} ${node.name}`}
            aria-expanded={!collapsed}
            onClick={() => onToggle(node.id)}
          >
            {collapsed ? (
              <ChevronRight aria-hidden="true" />
            ) : (
              <ChevronDown aria-hidden="true" />
            )}
          </IconButton>
        ) : (
          <span className="size-6 shrink-0" aria-hidden="true" />
        )}
        <Tooltip label={label.workspace ? `${label.workspace} · ${rowDetails}` : rowDetails} side="left" align="start">
          <span className="text-fg1 flex min-w-0 items-center gap-2 text-xs">
            {node.kind === "app" ? (
              <Cpu className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
            ) : node.kind === "other-app" ? (
              <AppWindow
                className="text-fg2 size-3.5 shrink-0"
                aria-hidden="true"
              />
            ) : node.terminal ? (
              <SquareTerminal
                className="text-fg2 size-3.5 shrink-0"
                aria-hidden="true"
              />
            ) : null}
            <span className={label.workspace ? "max-w-full shrink-0 truncate" : "truncate"}>{label.name}</span>
            {label.workspace && (
              <span className="text-fg3 min-w-0 truncate">{label.workspace}</span>
            )}
            {node.count > 1 && (
              <span className="text-fg3 shrink-0">×{node.count}</span>
            )}
          </span>
        </Tooltip>
      </div>
      <span
        role="gridcell"
        className="text-fg1 text-right text-xs tabular-nums"
      >
        {formatCpuPercent(node.cpuPercent, cpuReady && node.cpuSampled !== false)}
      </span>
      <span
        role="gridcell"
        className="text-fg2 text-right text-xs tabular-nums"
      >
        {formatResourceMemory(node.memoryBytes)}
      </span>
    </div>
  );
});

const ResourceMetricCell = memo(function ResourceMetricCell({
  label,
  metric,
  value,
  memorySource,
  overflowSampleCount = 0,
}: {
  label: string;
  metric: ResourceTrendMetric;
  value: string | null;
  memorySource: ProcessMetricsSnapshot["memorySource"] | null;
  overflowSampleCount?: number;
}) {
  const details =
    metric === "cpu"
      ? "CPU readout uses one logical core as 100%; trend is a share of total Mac CPU capacity."
      : memorySource === "footprint"
        ? "Memory readout uses physical footprint; trend is a share of total physical memory."
        : memorySource === "resident"
          ? "Memory readout uses resident working set; trend is a share of total physical memory."
          : "Memory source is unavailable; trend is a share of total physical memory.";
  const overflowNotice =
    metric === "memory" && overflowSampleCount > 0
      ? "At least one recent sample exceeded total physical memory; the trend is capped at 100%."
      : null;

  return (
    <Tooltip
      label={overflowNotice ? `${details} ${overflowNotice}` : details}
      side="bottom"
    >
      <div
        role="group"
        tabIndex={0}
        aria-label={`${label} usage${overflowNotice ? `; ${overflowNotice}` : ""}`}
        aria-busy={!value}
        className="h-5 min-w-0 focus-visible:outline-1 focus-visible:outline-accent"
      >
        <div className="flex h-5 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <span
              className={
                metric === "cpu"
                  ? "text-accent-text text-xs"
                  : "text-violet-text text-xs"
              }
            >
              {label}
            </span>
            {overflowNotice && (
              <span
                aria-hidden="true"
                className="text-violet-text text-3xxs whitespace-nowrap"
              >
                Recent ≥100%
              </span>
            )}
          </div>
          {value ? (
            <span className="text-fg1 text-sm font-medium tabular-nums">
              {value}
            </span>
          ) : (
            <SkeletonLine className="w-10" />
          )}
        </div>
      </div>
    </Tooltip>
  );
});

const ResourceTrendChart = memo(function ResourceTrendChart({
  cpuTrend,
  memoryTrend,
}: {
  cpuTrend: ResourceTrend;
  memoryTrend: ResourceTrend;
}) {
  const overflowNotice =
    memoryTrend.overflowSampleCount > 0
      ? " At least one recent memory sample exceeded total physical memory."
      : "";
  const description =
    "CPU is Zeros' aggregate CPU use (100% per logical core) divided by total Mac CPU capacity; memory is its share of total physical memory. The vertical scale is fixed at 0–100%, with higher values plotted at the 100% ceiling. The horizontal axis spans five minutes and leaves unsampled intervals blank." +
    overflowNotice;

  return (
    <Tooltip label={description} side="bottom">
      <div
        role="group"
        tabIndex={0}
        aria-label="CPU and memory share trend"
        aria-busy={!cpuTrend.path && !memoryTrend.path}
        className="mt-2 px-4 focus-visible:outline-1 focus-visible:outline-accent"
      >
        <div className="text-fg3 mb-1 text-3xxs">Share of this Mac</div>
        <div className="flex gap-2">
          <div
            aria-hidden="true"
            className="text-fg3 relative h-20 w-8 shrink-0 text-3xxs tabular-nums"
          >
            <span className="absolute top-0 left-0 -translate-y-1/2 leading-none">
              100%
            </span>
            <span className="absolute top-1/2 left-0 -translate-y-1/2 leading-none">
              50%
            </span>
            <span className="absolute bottom-0 left-0 translate-y-1/2 leading-none">
              0%
            </span>
          </div>
          <div className="relative h-20 min-w-0 flex-1">
            <svg
              viewBox="0 0 100 80"
              preserveAspectRatio="none"
              role="img"
              aria-label={description}
              className="h-20 w-full overflow-visible"
            >
              <path
                d="M0 0H100 M0 40H100 M0 80H100"
                fill="none"
                stroke="var(--border1)"
                strokeWidth="1"
                vectorEffect="non-scaling-stroke"
                aria-hidden="true"
              />
              {cpuTrend.path && (
                <path
                  d={cpuTrend.path}
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity="0.75"
                  strokeWidth="1.5"
                  vectorEffect="non-scaling-stroke"
                  className="text-accent-text"
                />
              )}
              {memoryTrend.path && (
                <path
                  d={memoryTrend.path}
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity="0.75"
                  strokeWidth="1.5"
                  vectorEffect="non-scaling-stroke"
                  className="text-violet-text"
                />
              )}
            </svg>
            {!cpuTrend.path && !memoryTrend.path && (
              <SkeletonLine className="pointer-events-none absolute left-2 top-1/2 w-1/3 -translate-y-1/2" />
            )}
          </div>
        </div>
        <div className="text-fg3 mt-1 flex justify-between pl-10 text-3xxs tabular-nums">
          <span>{RESOURCE_TREND_WINDOW_LABEL}</span>
          <span>now</span>
        </div>
      </div>
    </Tooltip>
  );
});

// --- ROOT COMPONENT ---

export const ResourceMonitor = memo(function ResourceMonitor({
  displayOnly = false,
}: ResourceMonitorProps) {
  const { ready } = useNativeRuntime();
  const resourceSummary = useInternalFeatureActive("resourceSummary");
  const enabled = ready && resourceSummary;
  const visible = enabled || displayOnly;
  // The foreground summary samples slowly; the open inspector samples faster.
  const [open, setOpen] = useState(false);
  const inspectorOpen = enabled && open;
  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled]);
  // Last confirmed app-global process snapshot; retained through refresh errors.
  const [snapshot, setSnapshot] = useState<ProcessMetricsSnapshot | null>(null);
  const [trendSamples, setTrendSamples] =
    useState<readonly ResourceTrendSample[]>([]);
  // Latest polling error; it never clears the retained confirmed snapshot.
  const [sampleError, setSampleError] = useState<string | null>(null);
  // App-global display scope; include terminal processes by default.
  const [includeTerminal, setIncludeTerminal] = useState(true);
  // Whether identical sibling processes are aggregated into one row.
  const [stack, setStack] = useState(false);
  // Whether rows retain their logical ownership hierarchy or render flat.
  const [tree, setTree] = useState(true);
  // Current table sort column.
  const [sortKey, setSortKey] = useState<ResourceSortKey>("memory");
  // Current table sort direction.
  const [sortDirection, setSortDirection] =
    useState<ResourceSortDirection>("desc");
  // Ephemeral per-popover disclosure state, pruned against every new view.
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(
    () => new Set(),
  );
  // Invalidates an older async sample after visibility/cadence changes.
  const requestGeneration = useRef(0);
  // A native read cannot be cancelled. Keep its lock through close/reopen and
  // let only the currently active effect schedule the next sample.
  const sampling = useRef(false);
  const afterSample = useRef<((stale: boolean) => void) | null>(null);
  // Rejects an older PTY inventory after an engine bridge replacement.
  const terminalGeneration = useRef(0);
  // Last confirmed terminal roots survive a transient bridge disconnect.
  const terminalOwnership = useRef<TerminalOwnership>({
    pids: [],
    known: false,
  });
  // Exact excluded process/key pair retained while the terminal census
  // revalidates. All-process snapshots continue updating independently.
  const lastTerminalSnapshot = useRef<ProcessMetricsSnapshot | null>(null);

  /** Refresh terminal ownership only from a currently connected exact engine.
   * A missing bridge is cold/unavailable, never an authoritative empty list. */
  const refreshTerminalOwnership = useCallback(
    async (timeoutMs = 1_000): Promise<void> => {
      if (!getActiveBridge()) {
        terminalOwnership.current = {
          ...terminalOwnership.current,
          known: false,
        };
        return;
      }
      const generation = ++terminalGeneration.current;
      try {
        const census = await ptyProcessCensus(timeoutMs);
        if (generation !== terminalGeneration.current || !getActiveBridge())
          return;
        if (!census) {
          terminalOwnership.current = {
            ...terminalOwnership.current,
            known: false,
          };
          return;
        }
        const processPids = census.pids;
        terminalOwnership.current = {
          // A newly-created node-pty session can briefly report PID 0 while its
          // host acknowledges the spawn. Treat that as an unsettled snapshot so
          // exclusion peaks cannot accidentally include the new terminal tree.
          known: processPids.every(
            (pid) => Number.isSafeInteger(pid) && pid > 0,
          ),
          pids: [...new Set(processPids)].filter(
            (pid) => Number.isSafeInteger(pid) && pid > 0,
          ),
          workspaces: [...census.workspaces].map(([pid, workspace]) => ({ pid, workspace })),
        };
      } catch {
        // Keep the PIDs for diagnostics but do not combine an unconfirmed key
        // with a new OS scan. The renderer retains the last exact excluded
        // snapshot while retrying.
        if (generation === terminalGeneration.current) {
          terminalOwnership.current = {
            ...terminalOwnership.current,
            known: false,
          };
        }
      }
    },
    [],
  );

  // Registry events make ownership changes visible immediately; the sampling
  // loop also refreshes the PID-only census because private Setup/ephemeral
  // sessions intentionally do not publish shared-terminal events.
  useEffect(() => {
    // The monitor is desktop chrome and renders null without the native
    // bridge, but hooks still run there. Without this guard a web/relay
    // session would issue a PTY_LIST per mount, terminal change, and
    // reconnect for a surface it never shows — and the engine withholds
    // processPids from non-local clients, so every one of them fails.
    if (!enabled || !open) return;
    let settleTimer: number | null = null;
    let detach: (() => void) | undefined;
    const active = () => !!detach && documentIsForeground();
    const refreshAfterRegistryChange = (): void => {
      if (!active()) return;
      terminalOwnership.current = {
        ...terminalOwnership.current,
        known: false,
      };
      void refreshTerminalOwnership();
      if (settleTimer != null) window.clearTimeout(settleTimer);
      // node-pty publishes the terminal registry before its async host has
      // necessarily returned the real PID. Re-read once after that handshake.
      settleTimer = window.setTimeout(
        () => { settleTimer = null; if (active()) void refreshTerminalOwnership(); },
        500,
      );
    };
    const stop = () => {
      terminalGeneration.current += 1;
      if (settleTimer != null) window.clearTimeout(settleTimer);
      settleTimer = null;
      detach?.(); detach = undefined;
    };
    const update = () => {
      if (!documentIsForeground()) { stop(); return; }
      if (detach) return;
      // Registry events may have been missed while inactive. The sample loop
      // performs the initial census before it requests the next OS snapshot.
      terminalOwnership.current = { ...terminalOwnership.current, known: false };
      const offTerminals = onPtyTerminalsChanged(refreshAfterRegistryChange);
      const offBridgeChange = onActiveBridgeChange(() => {
        terminalGeneration.current += 1;
        terminalOwnership.current = { pids: [], known: false };
      });
      const offBridge = onActiveBridgeConnected((_bridge, info) => {
        if (info.initial || !active()) return;
        terminalOwnership.current = { pids: [], known: false };
        void refreshTerminalOwnership();
      });
      detach = () => { offTerminals(); offBridgeChange(); offBridge(); };
    };
    const unwatch = observeForeground(update);
    update();
    return () => { unwatch(); stop(); };
  }, [open, enabled, refreshTerminalOwnership]);

  // Both cadences read the full app tree, including engine/agent children;
  // Electron-only metrics would change the memory scope when opening details.
  // Hidden, unfocused and disabled surfaces own no timer and start no reads.
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let active = false;
    let timer: number | null = null;
    let failedSamples = 0;
    const canSample = () => !disposed && active && documentIsForeground();

    const clearTimer = (): void => {
      if (timer != null) window.clearTimeout(timer);
      timer = null;
    };
    const schedule = (): void => {
      clearTimer();
      if (!canSample()) return;
      timer = window.setTimeout(
        () => { timer = null; void sample(); },
        open ? OPEN_SAMPLE_INTERVAL_MS : SUMMARY_SAMPLE_INTERVAL_MS,
      );
    };
    const sample = async (): Promise<void> => {
      if (!canSample() || sampling.current) return;
      sampling.current = true;
      const generation = ++requestGeneration.current;
      try {
        // Private Setup/ephemeral PTYs do not publish registry events.
        if (open) await refreshTerminalOwnership();
        if (!canSample() || generation !== requestGeneration.current) return;
        const ownership: TerminalOwnership = open
          ? terminalOwnership.current
          : { pids: [], known: false };
        const next = await processMetricsSnapshot({
          terminalPids: ownership.pids,
          terminalRootsKnown: ownership.known,
          processWorkspaces: ownership.workspaces ?? [],
          detail: true,
        });
        if (!canSample() || generation !== requestGeneration.current || !next)
          return;
        if (next.totals.excludingTerminals) {
          lastTerminalSnapshot.current = next;
        }
        setTrendSamples((current) => appendResourceTrendSample(current, next));
        setSnapshot(next);
        failedSamples = 0;
        setSampleError(null);
      } catch (error) {
        if (!canSample() || generation !== requestGeneration.current) return;
        // The next scheduled sample is already a bounded automatic retry.
        // Keep the confirmed sample quiet through one missed observation.
        failedSamples += 1;
        if (failedSamples > 1)
          setSampleError(error instanceof Error ? error.message : String(error));
      } finally {
        sampling.current = false;
        afterSample.current?.(generation !== requestGeneration.current);
      }
    };
    const handleActivity = (): void => {
      const next = documentIsForeground();
      if (next === active) {
        if (next && timer == null) void sample();
        return;
      }
      active = next;
      requestGeneration.current += 1;
      clearTimer();
      if (active) void sample();
    };
    afterSample.current = (stale) => {
      if (!canSample()) return;
      if (stale) void sample(); else schedule();
    };
    const unwatch = observeForeground(handleActivity);
    handleActivity();
    return () => {
      disposed = true;
      requestGeneration.current += 1;
      afterSample.current = null;
      clearTimer();
      unwatch();
    };
  }, [open, enabled, refreshTerminalOwnership]);

  const activeSnapshot = enabled ? snapshot : null;
  const selectedSnapshot = selectResourceSnapshot(
    includeTerminal,
    activeSnapshot,
    enabled ? lastTerminalSnapshot.current : null,
  );
  const displaySnapshot = selectedSnapshot.snapshot;
  const resolvedScope = displaySnapshot
    ? resolveResourceScope(includeTerminal, displaySnapshot.totals)
    : null;
  const totals: ProcessResourceTotals | null = resolvedScope?.totals ?? null;
  const includesTerminal = resolvedScope?.includesTerminal ?? true;
  const currentTerminalFilterAvailable =
    activeSnapshot?.totals.excludingTerminals != null;

  const view = useMemo(
    () =>
      open && displaySnapshot && totals
        ? buildResourceView({
            processes: displaySnapshot.processes,
            totals,
            tree,
            stack,
            includeTerminal: includesTerminal,
            sortKey,
            sortDirection,
          })
        : [],
    [
      displaySnapshot,
      includesTerminal,
      open,
      sortDirection,
      sortKey,
      stack,
      totals,
      tree,
    ],
  );
  const rows = useMemo(
    () =>
      flattenResourceView(view, collapsedIds, MAX_RENDERED_PROCESS_ROWS + 1),
    [collapsedIds, view],
  );
  const renderedRows = rows.slice(0, MAX_RENDERED_PROCESS_ROWS);
  const rowsOmitted = rows.length > MAX_RENDERED_PROCESS_ROWS;
  const otherAppNodes = useMemo(
    () =>
      open && displaySnapshot
        ? buildOtherAppNodes(
            displaySnapshot.otherApps ?? [],
            sortKey,
            sortDirection,
          )
        : [],
    [displaySnapshot, open, sortDirection, sortKey],
  );
  const systemParts = useMemo(
    () =>
      displaySnapshot
        ? systemSummaryParts(
            displaySnapshot.system ?? null,
            displaySnapshot.logicalCpuCount,
          )
        : [],
    [displaySnapshot],
  );
  const visibleSystemParts = useMemo(() => {
    const priority = { critical: 0, warning: 1, default: 2 };
    return systemParts
      .filter(
        (part) =>
          part.id === "pressure" || part.id === "free" || part.tone !== "default",
      )
      .sort((a, b) => priority[a.tone] - priority[b.tone])
      .slice(0, 3);
  }, [systemParts]);
  const systemDetails = systemParts
    .map((part) => (part.label ? `${part.label}: ${part.value}` : part.value))
    .join(" · ");
  const trendSamplesForDisplay = useMemo(
    () =>
      displaySnapshot
        ? trendSamples.filter(
            (sample) => sample.sampledAt <= displaySnapshot.sampledAt,
          )
        : [],
    [displaySnapshot, trendSamples],
  );
  const cpuTrend = useMemo(
    () =>
      buildResourceTrend(trendSamplesForDisplay, "cpu", includesTerminal, 100, 80),
    [includesTerminal, trendSamplesForDisplay],
  );
  const memoryTrend = useMemo(
    () =>
      buildResourceTrend(
        trendSamplesForDisplay,
        "memory",
        includesTerminal,
        100,
        80,
      ),
    [includesTerminal, trendSamplesForDisplay],
  );
  const cpuValue =
    totals &&
    displaySnapshot?.cpuReady &&
    view.every((node) => node.cpuSampled !== false)
      ? formatCpuPercent(totals.cpuPercent)
      : null;
  const memoryValue = totals ? formatResourceMemory(totals.memoryBytes) : null;

  // Bound disclosure state to the current live identities. Stable IDs retain
  // collapse choices; exited/reused processes cannot accumulate forever. The
  // live set walks the whole view rather than the rendered rows, which omit
  // anything inside a collapsed branch or past the row cap — pruning against
  // those would forget a nested branch the moment its parent was folded.
  useEffect(() => {
    const liveIds = collectResourceNodeIds(view);
    setCollapsedIds((current) => {
      if ([...current].every((id) => liveIds.has(id))) return current;
      return new Set([...current].filter((id) => liveIds.has(id)));
    });
  }, [view]);

  /** Clicking the active sort column reverses it; selecting a new numeric
   * column starts descending while names start ascending. */
  const handleSort = useCallback(
    (next: ResourceSortKey): void => {
      if (next === sortKey) {
        setSortDirection((direction) => (direction === "asc" ? "desc" : "asc"));
        return;
      }
      setSortKey(next);
      setSortDirection(next === "name" ? "asc" : "desc");
    },
    [sortKey],
  );

  /** Toggle one tree disclosure without rebuilding unrelated row state. */
  const handleToggle = useCallback((id: string): void => {
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Dedupes repeated clicks while main builds the report.
  const [copying, setCopying] = useState(false);

  /** Copy the full diagnostics report Electron main builds (process tree with
   * scrubbed command lines, Mac memory context, recent scrubbed app logs).
   * Command lines never cross into the renderer except inside that text. If
   * main cannot build it, fall back to the renderer's own snapshot. */
  const handleCopy = useCallback(async (): Promise<void> => {
    if (!displaySnapshot || !totals || copying) return;
    setCopying(true);
    try {
      const ownership = terminalOwnership.current;
      let text: string | null = null;
      let withLogs = false;
      try {
        const report = await processDiagnosticsReport({
          terminalPids: ownership.pids,
          terminalRootsKnown: ownership.known,
          processWorkspaces: ownership.workspaces ?? [],
        });
        if (report?.text) {
          text = report.text;
          withLogs = report.logCharacters > 0;
        }
      } catch {
        // An older main process lacks the command; the snapshot still helps.
      }
      text ??= copyResourceReport({
        sampledAt: displaySnapshot.sampledAt,
        cpuReady: displaySnapshot.cpuReady,
        logicalCpuCount: displaySnapshot.logicalCpuCount,
        scanDurationMs: displaySnapshot.scanDurationMs,
        includeTerminal: includesTerminal,
        totals,
        view,
        system: displaySnapshot.system ?? null,
        otherApps: otherAppNodes,
        memorySource: displaySnapshot.memorySource,
      });
      try {
        // An explicit diagnostic read only: no Design subscription, renderer
        // polling or source/workspace identifiers are added to resource logs.
        const { designRendererResources } = await import("../features/design-workspace/state/design-renderer-resources");
        text += "\n## Design renderer allocations\n" +
          "Logical allocation counters and estimates; physical process memory is reported above.\n" +
          JSON.stringify(designRendererResources(), null, 2) + "\n";
      } catch {
        text += "\nDesign renderer allocation counters unavailable.\n";
      }
      if (!(await copyToClipboardWithFallback(text))) {
        toast.error("Couldn't write to the clipboard — focus the app and retry.");
        return;
      }
      const kb = Math.max(1, Math.round(text.length / 1024));
      toast.success(
        withLogs
          ? `Diagnostics copied — ${kb} KB with recent app logs`
          : `Resource snapshot copied — ${kb} KB`,
      );
    } finally {
      setCopying(false);
    }
  }, [copying, displaySnapshot, includesTerminal, otherAppNodes, totals, view]);

  if (!visible) return null;

  const terminalControlLabel = !currentTerminalFilterAvailable
    ? includeTerminal
      ? "Terminal process filter unavailable"
      : "Include terminal processes"
    : includesTerminal
      ? "Exclude terminal processes"
      : "Include terminal processes";
  // The summary always shows the whole app, independently of the inspector's
  // terminal filter and its retained exact-key snapshot.
  const summaryMemory = activeSnapshot
    ? formatResourceMemory(activeSnapshot.totals.all.memoryBytes)
    : "—";
  const triggerLabel = activeSnapshot
    ? `${summaryMemory} ${activeSnapshot.memorySource === "footprint" ? "memory" : "resident memory"}, including terminal processes`
    : "App resource usage";

  return (
    <div className="flex h-full shrink-0 items-center">
      <Popover
        open={inspectorOpen}
        onOpenChange={(next) => {
          if (enabled) setOpen(next);
        }}
      >
        <Tooltip label={triggerLabel} side="bottom" disabled={inspectorOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="h-6 shrink-0 gap-1 rounded-md border-border2 px-1.5 text-3xxs text-fg2 hover:bg-(--surface-hover) hover:text-fg1 data-[active=true]:bg-(--surface-hover) data-[active=true]:text-fg1 [&_svg]:size-3"
              data-active={inspectorOpen}
              aria-label="App resources"
              aria-expanded={inspectorOpen}
              aria-disabled={displayOnly || undefined}
              disabled={displayOnly}
            >
              <Cpu className="size-3" strokeWidth={1.5} aria-hidden="true" />
              <span className="tabular-nums">{summaryMemory}</span>
            </Button>
          </PopoverTrigger>
        </Tooltip>
        {/* The monitor sits at the sidebar's top edge, so the panel opens
            toward the content area rather than back over the sidebar. */}
        <PopoverContent
          aria-label="App resources"
          align="start"
          sideOffset={5}
          size="lg"
          padding="none"
        >
          <div className="flex items-center justify-between gap-4 p-4 pb-3">
            <div className="flex min-w-0 items-center gap-2">
              <div className="text-fg2 text-xs font-medium">Resources</div>
              {!displaySnapshot && (
                <RunStream
                  size={12}
                  className="text-fg3"
                  label="Loading resource metrics"
                />
              )}
            </div>
            <Inline gap={1} align="center" className="shrink-0">
              <Tooltip
                label={
                  currentTerminalFilterAvailable
                    ? includesTerminal
                      ? "Exclude terminals"
                      : "Include terminals"
                    : includeTerminal
                      ? "Loading terminals"
                      : "Include terminals"
                }
                side="bottom"
              >
                <IconButton
                  type="button"
                  size="standard"
                  label={terminalControlLabel}
                  aria-pressed={includesTerminal}
                  disabled={!currentTerminalFilterAvailable && includeTerminal}
                  onClick={() => setIncludeTerminal((included) => !included)}
                >
                  <SquareTerminal aria-hidden="true" />
                </IconButton>
              </Tooltip>
              <Tooltip
                label={
                  stack
                    ? "Ungroup processes"
                    : "Group processes"
                }
                side="bottom"
              >
                <IconButton
                  type="button"
                  size="standard"
                  label={
                    stack
                      ? "Unstack matching processes"
                      : "Stack matching processes"
                  }
                  aria-pressed={stack}
                  onClick={() => setStack((stacked) => !stacked)}
                >
                  <Layers3 aria-hidden="true" />
                </IconButton>
              </Tooltip>
              <Tooltip
                label={tree ? "Flat view" : "Tree view"}
                side="bottom"
              >
                <IconButton
                  type="button"
                  size="standard"
                  label={tree ? "Use flat view" : "Use tree view"}
                  aria-pressed={tree}
                  onClick={() => setTree((treeView) => !treeView)}
                >
                  <GitFork aria-hidden="true" />
                </IconButton>
              </Tooltip>
              <Tooltip
                label="Copy diagnostics"
                side="bottom"
              >
                <IconButton
                  type="button"
                  size="standard"
                  label="Copy diagnostics"
                  aria-busy={copying}
                  disabled={!displaySnapshot || !totals || copying}
                  onClick={() => void handleCopy()}
                >
                  <Copy aria-hidden="true" />
                </IconButton>
              </Tooltip>
            </Inline>
          </div>

          <div className="grid grid-cols-2 gap-4 px-4">
            <ResourceMetricCell
              label="CPU"
              metric="cpu"
              value={cpuValue}
              memorySource={displaySnapshot?.memorySource ?? null}
            />
            <ResourceMetricCell
              label="Memory"
              metric="memory"
              value={memoryValue}
              memorySource={displaySnapshot?.memorySource ?? null}
              overflowSampleCount={memoryTrend.overflowSampleCount}
            />
          </div>
          <ResourceTrendChart
            cpuTrend={cpuTrend}
            memoryTrend={memoryTrend}
          />

          <div
            className="text-fg3 mt-2 flex h-5 items-center justify-between gap-3 px-4 text-3xxs"
            aria-busy={!totals}
          >
            {totals ? (
              <span className="text-fg2 shrink-0 tabular-nums">
                {totals.processCount} processes
              </span>
            ) : (
              <SkeletonLine className="w-20" />
            )}
            {totals && displaySnapshot ? (
              <div className="flex min-w-0 items-center gap-3">
                <Tooltip
                  label={`CPU peak ${totals.peakCpuAt == null ? "—" : formatCpuPercent(totals.peakCpuPercent)} at ${formatPeakTime(totals.peakCpuAt)} since monitoring started`}
                  side="bottom"
                >
                  <span
                    tabIndex={0}
                    className="whitespace-nowrap focus-visible:outline-1 focus-visible:outline-accent"
                  >
                    CPU peak{" "}
                    <strong className="text-fg2 font-medium tabular-nums">
                      {totals.peakCpuAt == null
                        ? "—"
                        : formatCpuPercent(totals.peakCpuPercent)}
                    </strong>
                  </span>
                </Tooltip>
                <Tooltip
                  label={`Memory peak ${totals.peakMemoryAt == null ? "—" : formatResourceMemory(totals.peakMemoryBytes)} at ${formatPeakTime(totals.peakMemoryAt)} since monitoring started`}
                  side="bottom"
                >
                  <span
                    tabIndex={0}
                    className="whitespace-nowrap focus-visible:outline-1 focus-visible:outline-accent"
                  >
                    Memory peak{" "}
                    <strong className="text-fg2 font-medium tabular-nums">
                      {totals.peakMemoryAt == null
                        ? "—"
                        : formatResourceMemory(totals.peakMemoryBytes)}
                    </strong>
                  </span>
                </Tooltip>
              </div>
            ) : (
              <div className="flex items-center gap-3" aria-hidden="true">
                <SkeletonLine className="w-24" />
                <SkeletonLine className="w-28" />
              </div>
            )}
          </div>

          <div className="text-fg3 mt-2 flex h-5 min-w-0 items-center gap-2 overflow-hidden px-4 text-3xxs">
            <span className="shrink-0">Mac</span>
            <span aria-hidden="true">·</span>
            <Tooltip
              label={systemDetails || "Mac system details unavailable"}
              side="bottom"
            >
              <span
                role="group"
                tabIndex={0}
                aria-label={`Mac status: ${systemDetails || "unavailable"}`}
                className="text-fg2 block min-w-0 truncate focus-visible:outline-1 focus-visible:outline-accent"
              >
                {visibleSystemParts.length > 0
                  ? visibleSystemParts.map((part, index) => (
                      <span key={part.id} className="whitespace-nowrap">
                        {index > 0 && " · "}
                        {part.label &&
                          `${part.id === "pressure" ? "Memory" : part.label} `}
                        <span className={SYSTEM_TONE_CLASS[part.tone]}>
                          {part.value}
                        </span>
                      </span>
                    ))
                  : "—"}
              </span>
            </Tooltip>
          </div>

          <div className="sr-only" role="status">
            {displaySnapshot
              ? sampleError
                ? "Resource refresh delayed."
                : ""
              : sampleError
                ? "Resource sample unavailable; retrying."
                : "Collecting resource sample."}
          </div>

          <Separator />

          <div
            role="treegrid"
            aria-label="App resource processes"
            aria-busy={!totals || !displaySnapshot}
          >
              <div
                role="row"
                className="grid grid-cols-[minmax(0,1fr)_5.5rem_6.5rem] items-center gap-1 px-2 py-1"
              >
                <div role="columnheader">
                  <ResourceSortButton
                    sortKey="name"
                    label="Name"
                    activeKey={sortKey}
                    direction={sortDirection}
                    align="start"
                    onSelect={handleSort}
                  />
                </div>
                <div role="columnheader" className="flex justify-end">
                  <ResourceSortButton
                    sortKey="cpu"
                    label="CPU"
                    activeKey={sortKey}
                    direction={sortDirection}
                    align="end"
                    onSelect={handleSort}
                  />
                </div>
                <div role="columnheader" className="flex justify-end">
                  <ResourceSortButton
                    sortKey="memory"
                    label="Memory"
                    activeKey={sortKey}
                    direction={sortDirection}
                    align="end"
                    onSelect={handleSort}
                  />
                </div>
              </div>
              <ScrollArea className="max-h-[min(28rem,calc(100vh-13rem))] min-h-28">
                <div className="pb-2">
                  {displaySnapshot && totals ? (
                    <>
                      {renderedRows.map(({ node, depth }) => (
                        <ResourceProcessRow
                          key={node.id}
                          node={node}
                          depth={depth}
                          collapsed={collapsedIds.has(node.id)}
                          cpuReady={displaySnapshot.cpuReady}
                          onToggle={handleToggle}
                        />
                      ))}
                      {rowsOmitted && (
                        <div role="row">
                          <div
                            role="gridcell"
                            className="text-fg3 px-4 py-2 text-xs"
                          >
                            More than {MAX_RENDERED_PROCESS_ROWS} rows — sort,
                            stack, or collapse branches to narrow the view.
                          </div>
                        </div>
                      )}
                      {otherAppNodes.length > 0 && (
                        <>
                          <div role="row">
                            <div
                              role="gridcell"
                              className="text-fg3 px-4 pt-2 pb-1 text-xs"
                            >
                              Other Zeros apps on this Mac
                            </div>
                          </div>
                          {otherAppNodes.map((node) => (
                            <ResourceProcessRow
                              key={node.id}
                              node={node}
                              depth={0}
                              collapsed={false}
                              cpuReady={displaySnapshot.cpuReady}
                              onToggle={handleToggle}
                            />
                          ))}
                        </>
                      )}
                    </>
                  ) : (
                    <div className="space-y-0" aria-hidden="true">
                      {Array.from({ length: 3 }, (_, index) => (
                        <div
                          key={index}
                          className="grid min-h-7 grid-cols-[minmax(0,1fr)_5.5rem_6.5rem] items-center gap-1 px-2"
                        >
                          <SkeletonLine className="w-24" />
                          <SkeletonLine className="ml-auto w-10" />
                          <SkeletonLine className="ml-auto w-12" />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </ScrollArea>
          </div>

          <Separator />
          <div
            className="text-fg3 flex h-8 items-center justify-between gap-4 px-4 py-2 text-3xxs"
            aria-busy={!displaySnapshot}
          >
            {displaySnapshot ? (
              <span className="truncate tabular-nums">
                Sampled {formatSampleAge(displaySnapshot.sampledAt)} · scan{" "}
                {Math.round(displaySnapshot.scanDurationMs)} ms
                {sampleError ? " · refresh delayed" : ""}
                {!currentTerminalFilterAvailable && displaySnapshot
                  ? " · terminal filter pending"
                  : ""}
              </span>
            ) : (
              <SkeletonLine className="w-36" />
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
});
