import { describe, expect, it } from "vitest";
import {
  LocalTranscriptPerformanceTracker,
  LOCAL_TRANSCRIPT_PERFORMANCE_MARKS,
  type TranscriptPaintRow,
  visibleLocalTranscriptTurnIds,
} from "../local-transcript-performance";

class Timeline {
  marks: { name: string; startTime: number; detail?: unknown }[] = [];
  measures: { name: string; options: unknown }[] = [];

  mark(name: string, options?: { detail?: unknown }) {
    const entry = { name, startTime: this.marks.length * 10, detail: options?.detail };
    this.marks.push(entry);
    return entry as PerformanceMark;
  }

  measure(name: string, options: unknown) {
    this.measures.push({ name, options });
    return {} as PerformanceMeasure;
  }
}

const localInput = (overrides: Partial<{
  transcriptState: string;
  presentationPresent: boolean;
  cachePresentation: boolean;
  windowVersion: number;
}> = {}) => ({
  chatId: "local-chat",
  isLocal: true,
  active: true,
  transcriptState: "resident",
  presentationPresent: false,
  cachePresentation: false,
  windowVersion: 1,
  ...overrides,
});

describe("Local transcript performance witnesses", () => {
  it("separates cache paint from accepted authoritative DOM-frame paint and stops needing a witness", () => {
    const timeline = new Timeline();
    const tracker = new LocalTranscriptPerformanceTracker(timeline as unknown as Performance, () => true);
    tracker.markRendererBoot();
    tracker.rememberCacheWindow("local-chat", ["cached-turn"]);
    const cacheContext = localInput({
      transcriptState: "loading",
      presentationPresent: true,
      cachePresentation: true,
      windowVersion: 1,
    });
    expect(tracker.needsVisiblePaint(cacheContext)).toBe(true);
    expect(tracker.reportVisiblePaint({ ...cacheContext, visibleTurnIds: ["cached-turn"] })).toBe("cache");
    expect(tracker.needsVisiblePaint(cacheContext)).toBe(false);
    expect(timeline.marks.map((entry) => entry.name)).toContain(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.cachePaint);
    expect(timeline.marks.map((entry) => entry.name)).not.toContain(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.authoritativePaint);

    tracker.markBridgeReady("local-chat");
    tracker.rememberAuthoritativeWindow("local-chat", ["database-turn"], 42);
    const authoritativeContext = localInput({ windowVersion: 2 });
    expect(tracker.windowVersion("local-chat")).toBe(2);
    expect(tracker.needsVisiblePaint(authoritativeContext)).toBe(true);
    expect(tracker.reportVisiblePaint({ ...authoritativeContext, visibleTurnIds: ["cached-turn"] })).toBe("pending");
    expect(tracker.reportVisiblePaint({ ...authoritativeContext, visibleTurnIds: ["database-turn"] })).toBe("authoritative");
    expect(tracker.needsVisiblePaint(authoritativeContext)).toBe(false);
    expect(tracker.reportVisiblePaint({ ...authoritativeContext, visibleTurnIds: ["database-turn"] })).toBe("complete");
    tracker.rememberAuthoritativeWindow("local-chat", ["database-turn", "streamed-turn"], 43);
    expect(tracker.needsVisiblePaint(localInput({ windowVersion: 3 }))).toBe(false);
    const authoritativeMark = timeline.marks.find((entry) => entry.name === LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.authoritativePaint);
    expect(authoritativeMark?.detail).toMatchObject({
      acceptedRevision: 42,
      revisionKind: "source-history",
      windowVersion: 2,
      witness: "dom-frame",
    });
    expect(timeline.measures).toHaveLength(1);
  });

  it("rejects resident state, unrelated or provisional rows, inactive surfaces, and Cloud", () => {
    const timeline = new Timeline();
    const tracker = new LocalTranscriptPerformanceTracker(timeline as unknown as Performance, () => true);
    tracker.rememberCacheWindow("local-chat", ["cached-turn"]);
    tracker.rememberAuthoritativeWindow("local-chat", ["database-turn"], 1);
    const input = localInput({ windowVersion: 2 });
    expect(tracker.reportVisiblePaint({ ...input, visibleTurnIds: ["cached-turn"] })).toBe("pending");
    expect(tracker.reportVisiblePaint({ ...input, active: false, visibleTurnIds: ["database-turn"] })).toBe("complete");
    expect(tracker.reportVisiblePaint({ ...input, isLocal: false, visibleTurnIds: ["database-turn"] })).toBe("complete");
    expect(tracker.needsVisiblePaint({ ...input, isLocal: false })).toBe(false);
    expect(timeline.marks.map((entry) => entry.name)).not.toContain(LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.authoritativePaint);
  });

  it("does not schedule an authoritative witness without an accepted data revision", () => {
    const tracker = new LocalTranscriptPerformanceTracker(new Timeline() as unknown as Performance, () => true);
    tracker.rememberAuthoritativeWindow("local-chat", ["database-turn"], null);
    expect(tracker.acceptedRevision("local-chat")).toBe(null);
    expect(tracker.needsVisiblePaint(localInput({ windowVersion: 1 }))).toBe(false);
  });

  it("keeps a repeated cache presentation on its accepted window version for switch frames", () => {
    const tracker = new LocalTranscriptPerformanceTracker(new Timeline() as unknown as Performance, () => true);
    tracker.rememberCacheWindow("local-chat", ["cached-turn"]);
    const windowVersion = tracker.windowVersion("local-chat");
    const sequence = tracker.noteSwitchClick(1000);
    tracker.associateSwitchDestination(sequence, "local-chat");
    tracker.rememberCacheWindow("local-chat", ["cached-turn"]);
    const cacheContext = localInput({
      transcriptState: "loading",
      presentationPresent: true,
      cachePresentation: true,
      windowVersion,
    });

    expect(tracker.windowVersion("local-chat")).toBe(windowVersion);
    expect(tracker.needsVisiblePaint(cacheContext)).toBe(true);
    expect(tracker.reportVisiblePaint({ ...cacheContext, visibleTurnIds: ["cached-turn"] })).toBe("switch");
  });

  it("records every repeated click-to-destination frame independently", () => {
    const timeline = new Timeline();
    const tracker = new LocalTranscriptPerformanceTracker(timeline as unknown as Performance, () => true);
    tracker.rememberAuthoritativeWindow("local-chat", ["database-turn"], 8);
    const paintContext = localInput({ windowVersion: 1 });
    expect(tracker.reportVisiblePaint({ ...paintContext, visibleTurnIds: ["database-turn"] })).toBe("authoritative");

    for (const expectedSequence of [1, 2]) {
      const sequence = tracker.noteSwitchClick(1000 + expectedSequence);
      expect(sequence).toBe(expectedSequence);
      tracker.associateSwitchDestination(sequence, "local-chat");
      expect(tracker.needsVisiblePaint(paintContext)).toBe(true);
      expect(tracker.reportVisiblePaint({ ...paintContext, visibleTurnIds: ["database-turn"] })).toBe("switch");
      expect(tracker.needsVisiblePaint(paintContext)).toBe(false);
    }
    expect(timeline.marks.filter((entry) => entry.name === LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.switchClick)).toHaveLength(2);
    const frameMarks = timeline.marks.filter((entry) => entry.name === LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.switchDestinationFrame);
    expect(frameMarks).toHaveLength(2);
    expect(frameMarks.map((entry) => (entry.detail as { switchSequence: number }).switchSequence)).toEqual([1, 2]);
  });

  it("requires a visible, nondeferred prompt content marker matching the accepted render revision", () => {
    const rect = (top: number, left: number, bottom: number, right: number) => ({
      top, left, bottom, right, width: right - left, height: bottom - top,
    });
    const row = (checkpointId: string, overrides: Partial<TranscriptPaintRow> = {}): TranscriptPaintRow => ({
      checkpointId,
      contentId: checkpointId,
      rect: rect(10, 10, 40, 90),
      deferred: false,
      shown: true,
      connected: true,
      ...overrides,
    });
    expect(visibleLocalTranscriptTurnIds({
      scrollRect: rect(0, 0, 100, 100),
      viewportRect: rect(0, 0, 100, 100),
      rootWindowVersion: 3,
      rootAcceptedRevision: 8,
      windowVersion: 3,
      acceptedRevision: 8,
      requireAcceptedRevision: true,
      rows: [
        row("visible"),
        row("offscreen", { rect: rect(120, 10, 150, 90) }),
        row("deferred", { deferred: true }),
        row("header-only", { contentId: null }),
        row("wrong-content-id", { contentId: "other-message" }),
        row("detached", { connected: false }),
        row("hidden", { shown: false }),
      ],
    })).toEqual(["visible"]);

    const input = {
      scrollRect: rect(0, 0, 100, 100),
      viewportRect: rect(0, 0, 100, 100),
      windowVersion: 3,
      acceptedRevision: 8,
      requireAcceptedRevision: true,
      rows: [row("visible")],
    };
    expect(visibleLocalTranscriptTurnIds({ ...input, rootWindowVersion: 2, rootAcceptedRevision: 8 })).toEqual([]);
    expect(visibleLocalTranscriptTurnIds({ ...input, rootWindowVersion: 3, rootAcceptedRevision: 7 })).toEqual([]);
    expect(visibleLocalTranscriptTurnIds({ ...input, rootWindowVersion: 3, rootAcceptedRevision: null })).toEqual([]);
  });

  it("does not allocate transcript tracking state when benchmarking is disabled", () => {
    const timeline = new Timeline();
    const tracker = new LocalTranscriptPerformanceTracker(timeline as unknown as Performance, () => false);
    tracker.markRendererBoot();
    tracker.markBridgeReady("local-chat");
    tracker.rememberAuthoritativeWindow("local-chat", ["database-turn"], 42);

    expect(tracker.runSequence("local-chat")).toBe(null);
    expect(tracker.windowVersion("local-chat")).toBe(0);
    expect(tracker.acceptedRevision("local-chat")).toBe(null);
    expect(timeline.marks).toEqual([]);
  });

  it("records the opt-in observer scan cost as aggregate timing counters", () => {
    const timeline = new Timeline();
    const tracker = new LocalTranscriptPerformanceTracker(timeline as unknown as Performance, () => true);
    tracker.rememberAuthoritativeWindow("local-chat", ["turn"]);
    tracker.recordPaintProbeOverhead("local-chat", {
      scanCount: 2,
      rowsScanned: 8,
      scanMs: 1.5,
      observerCallbacks: 3,
      scheduleCalls: 4,
      observerRetired: true,
      completed: true,
      witnessResult: "authoritative",
      switchSequence: null,
    });
    const overhead = timeline.marks.find((entry) => entry.name === LOCAL_TRANSCRIPT_PERFORMANCE_MARKS.paintProbeOverhead);
    expect(overhead?.detail).toMatchObject({
      scanCount: 2,
      rowsScanned: 8,
      scanMs: 1.5,
      observerCallbacks: 3,
      scheduleCalls: 4,
      observerRetired: true,
      completed: true,
      witnessResult: "authoritative",
    });
  });
});
