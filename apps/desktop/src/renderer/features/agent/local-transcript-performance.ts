export const LOCAL_TRANSCRIPT_PERFORMANCE_MARKS = {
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
} as const;

type PaintState = "loading" | "resident" | string;
type PerformanceTimeline = Pick<Performance, "mark" | "measure">;

type TranscriptPaintRun = {
  chatId: string;
  sequence: number;
  version: number;
  cacheTurnIds: Set<string>;
  authoritativeTurnIds: Set<string>;
  authoritativeRevision: number | null;
  authoritativeRevisionKind: string | null;
  bridgeMarked: boolean;
  authoritativeWindowMarked: boolean;
  cachePainted: boolean;
  firstVisiblePainted: boolean;
  authoritativePainted: boolean;
};

type VisiblePaintInput = {
  chatId: string;
  isLocal: boolean;
  active: boolean;
  transcriptState: PaintState;
  presentationPresent: boolean;
  cachePresentation: boolean;
  visibleTurnIds: readonly string[];
  windowVersion: number;
};

export type PaintRect = { top: number; left: number; bottom: number; right: number; width: number; height: number };

export type TranscriptPaintRow = {
  checkpointId: string | null;
  contentId: string | null;
  rect: PaintRect;
  deferred: boolean;
  shown: boolean;
  connected: boolean;
};

export function visibleLocalTranscriptTurnIds(input: {
  scrollRect: PaintRect;
  viewportRect: PaintRect;
  rows: readonly TranscriptPaintRow[];
  rootWindowVersion: number | null;
  rootAcceptedRevision: number | null;
  windowVersion: number;
  acceptedRevision: number | null;
  requireAcceptedRevision: boolean;
}): string[] {
  if (
    input.rootWindowVersion !== input.windowVersion ||
    input.rootAcceptedRevision !== input.acceptedRevision ||
    (input.requireAcceptedRevision && input.rootAcceptedRevision === null)
  ) return [];

  const left = Math.max(input.scrollRect.left, input.viewportRect.left);
  const top = Math.max(input.scrollRect.top, input.viewportRect.top);
  const right = Math.min(input.scrollRect.right, input.viewportRect.right);
  const bottom = Math.min(input.scrollRect.bottom, input.viewportRect.bottom);
  if (right <= left || bottom <= top) return [];

  const visible = new Set<string>();
  for (const row of input.rows) {
    const id = row.checkpointId?.trim();
    if (
      !id ||
      row.contentId !== id ||
      row.deferred ||
      !row.shown ||
      !row.connected
    ) continue;
    if (row.rect.width <= 0 || row.rect.height <= 0) continue;
    if (row.rect.right <= left || row.rect.left >= right || row.rect.bottom <= top || row.rect.top >= bottom) continue;
    visible.add(id);
  }
  return [...visible];
}

export class LocalTranscriptPerformanceTracker {
  private readonly runs = new Map<string, TranscriptPaintRun>();
  private nextSequence = 1;
  private nextSwitchSequence = 1;
  private rendererBootMark: PerformanceMark | null = null;
  private pendingSwitchClick: number | null = null;
  private readonly pendingSwitches = new Map<string, number>();

  constructor(
    private readonly timeline: PerformanceTimeline | undefined =
      typeof performance === "undefined" ? undefined : performance,
    private readonly benchmarkEnabled: () => boolean = () =>
      typeof window !== "undefined" && window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ === true,
  ) {}

  markRendererBoot(): void {
    if (!this.benchmarkEnabled() || this.rendererBootMark) return;
    this.rendererBootMark = this.timeline?.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.rendererBoot, {
      detail: { epochMs: this.epochNow() },
    }) ?? null;
  }

  markBridgeReady(chatId: string): void {
    if (!this.benchmarkEnabled()) return;
    const run = this.runFor(chatId);
    if (run.bridgeMarked) return;
    run.bridgeMarked = true;
    this.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.bridgeReady, run);
  }

  rememberCacheWindow(chatId: string, turnIds: readonly string[]): void {
    if (!this.benchmarkEnabled()) return;
    const run = this.runFor(chatId);
    const nextTurnIds = [...new Set(turnIds.filter(Boolean))];
    const currentTurnIds = [...run.cacheTurnIds];
    if (nextTurnIds.length === currentTurnIds.length &&
        nextTurnIds.every((turnId, index) => turnId === currentTurnIds[index])) return;
    run.cacheTurnIds = new Set(nextTurnIds);
    run.version += 1;
  }

  rememberAuthoritativeWindow(chatId: string, turnIds: readonly string[], revision?: number | null): void {
    if (!this.benchmarkEnabled()) return;
    const run = this.runFor(chatId);
    run.authoritativeTurnIds = new Set(turnIds.filter(Boolean));
    run.version += 1;
    run.authoritativeRevision = revision === undefined ? run.version : revision;
    run.authoritativeRevisionKind = revision === undefined ? "accepted-local-window" : "source-history";
    if (run.authoritativeWindowMarked) return;
    run.authoritativeWindowMarked = true;
    this.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.authoritativeWindow, run, {
      acceptedRevision: run.authoritativeRevision,
      revisionKind: run.authoritativeRevisionKind,
      windowVersion: run.version,
    });
  }

  windowVersion(chatId: string | null | undefined): number {
    return chatId ? this.runs.get(chatId)?.version ?? 0 : 0;
  }

  acceptedRevision(chatId: string | null | undefined): number | null {
    return chatId ? this.runs.get(chatId)?.authoritativeRevision ?? null : null;
  }

  runSequence(chatId: string | null | undefined): number | null {
    return chatId ? this.runs.get(chatId)?.sequence ?? null : null;
  }

  needsVisiblePaint(input: Omit<VisiblePaintInput, "visibleTurnIds">): boolean {
    if (!input.chatId || !input.isLocal || !input.active) return false;
    const run = this.runs.get(input.chatId);
    const switchPending = this.pendingSwitches.has(input.chatId);
    if (!run) return switchPending;
    if (switchPending) {
      return input.transcriptState === "loading"
        ? input.presentationPresent && input.cachePresentation && run.cacheTurnIds.size > 0
        : input.transcriptState === "resident" && !input.presentationPresent &&
          run.authoritativeRevision !== null && run.authoritativeTurnIds.size > 0;
    }
    return input.transcriptState === "loading"
      ? input.presentationPresent && input.cachePresentation && !run.cachePainted && run.cacheTurnIds.size > 0
      : input.transcriptState === "resident" && !input.presentationPresent &&
        run.authoritativeRevision !== null && !run.authoritativePainted && run.authoritativeTurnIds.size > 0;
  }

  noteSwitchClick(epochMs?: number, sourceChatId?: string): number {
    const switchSequence = this.nextSwitchSequence++;
    this.pendingSwitchClick = switchSequence;
    this.timeline?.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.switchClick, {
      detail: { switchSequence, epochMs: epochMs ?? this.epochNow(), sourceChatId },
    });
    return switchSequence;
  }

  associateSwitchDestination(switchSequence: number, chatId: string): void {
    if (this.pendingSwitchClick !== switchSequence) return;
    this.pendingSwitchClick = null;
    this.pendingSwitches.set(chatId, switchSequence);
    if (this.pendingSwitches.size > 8) this.pendingSwitches.delete(this.pendingSwitches.keys().next().value!);
  }

  switchSequence(chatId: string): number | null {
    return this.pendingSwitches.get(chatId) ?? null;
  }

  reportVisiblePaint(input: VisiblePaintInput): "pending" | "complete" | "cache" | "authoritative" | "switch" {
    if (!input.chatId || !input.isLocal || !input.active) return "complete";
    const run = this.runs.get(input.chatId);
    if (!run || input.windowVersion !== run.version) return "complete";

    const cacheVisible = input.transcriptState === "loading" && input.presentationPresent && input.cachePresentation &&
      input.visibleTurnIds.some((id) => run.cacheTurnIds.has(id));
    const authoritativeVisible = input.transcriptState === "resident" && !input.presentationPresent &&
      run.authoritativeRevision !== null &&
      input.visibleTurnIds.some((id) => run.authoritativeTurnIds.has(id));
    const switchSequence = this.pendingSwitches.get(input.chatId);
    let result: "pending" | "cache" | "authoritative" = "pending";
    if (cacheVisible && !run.cachePainted) {
      run.cachePainted = true;
      this.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.cachePaint, run, { windowVersion: run.version, witness: "dom-frame" });
      this.markFirstVisiblePaint(run, "cache");
      result = "cache";
    }

    if (authoritativeVisible && !run.authoritativePainted) {
      run.authoritativePainted = true;
      const mark = this.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.authoritativePaint, run, {
        windowVersion: run.version,
        acceptedRevision: run.authoritativeRevision,
        revisionKind: run.authoritativeRevisionKind,
        witness: "dom-frame",
      });
      this.markFirstVisiblePaint(run, "authoritative");
      if (mark && this.rendererBootMark) {
        this.timeline?.measure(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.rendererToAuthoritativePaint, {
          start: this.rendererBootMark.startTime,
          end: mark.startTime,
          detail: { chatId: run.chatId, sequence: run.sequence },
        });
      }
      result = "authoritative";
    }

    if (switchSequence && (cacheVisible || authoritativeVisible)) {
      this.pendingSwitches.delete(input.chatId);
      this.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.switchDestinationFrame, run, {
        switchSequence,
        source: cacheVisible ? "cache" : "authoritative",
        witness: "dom-frame",
        windowVersion: run.version,
        acceptedRevision: run.authoritativeRevision,
        revisionKind: run.authoritativeRevisionKind,
      });
      return "switch";
    }

    if (result !== "pending") return result;
    return run.authoritativePainted ? "complete" : "pending";
  }

  recordPaintProbeOverhead(chatId: string, detail: Record<string, number | boolean | string | null>): void {
    const run = this.runs.get(chatId);
    if (run) this.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.paintProbeOverhead, run, detail);
  }

  private runFor(chatId: string): TranscriptPaintRun {
    const current = this.runs.get(chatId);
    if (current) {
      this.runs.delete(chatId);
      this.runs.set(chatId, current);
      return current;
    }
    const run: TranscriptPaintRun = {
      chatId,
      sequence: this.nextSequence++,
      version: 0,
      cacheTurnIds: new Set(),
      authoritativeTurnIds: new Set(),
      authoritativeRevision: null,
      authoritativeRevisionKind: null,
      bridgeMarked: false,
      authoritativeWindowMarked: false,
      cachePainted: false,
      firstVisiblePainted: false,
      authoritativePainted: false,
    };
    this.runs.set(chatId, run);
    if (this.runs.size > 8) this.runs.delete(this.runs.keys().next().value!);
    return run;
  }

  private mark(name: string, run: TranscriptPaintRun, detail?: Record<string, unknown>): PerformanceMark | undefined {
    return this.timeline?.mark(name, {
      detail: { chatId: run.chatId, sequence: run.sequence, epochMs: this.epochNow(), ...detail },
    });
  }

  private epochNow(): number {
    return typeof performance === "undefined" ? Date.now() : performance.timeOrigin + performance.now();
  }

  private markFirstVisiblePaint(run: TranscriptPaintRun, source: "cache" | "authoritative"): void {
    if (run.firstVisiblePainted) return;
    run.firstVisiblePainted = true;
    this.mark(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.firstVisiblePaint, run, { source, witness: "dom-frame" });
  }
}

export const localTranscriptPerformance = new LocalTranscriptPerformanceTracker();
