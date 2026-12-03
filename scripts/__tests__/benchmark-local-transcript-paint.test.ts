import { describe, expect, it } from "vitest";
import {
  deriveRun,
  commonStartIntervalIntersectionMs,
  parseBenchmarkOptions,
  restoreExpectedLocation,
  summarizeBenchmarkRuns,
  summarizeSwitchSamples,
  TRANSCRIPT_MARKS,
} from "../benchmark-local-transcript-paint.mjs";

const validOptions = [
  "--executable", "/app", "--data-dir", "/profile",
  "--expected-chat-id", "chat-mx7gt894-ybbs",
  "--expected-workspace-id", "ws_5012c8-vandyke",
  "--source-revision", "abcdef123456", "--build-label", "instrumented-source",
  "--switch-chat-id", "chat-mx7gtyvp-hp1t",
];

describe("local transcript benchmark summary", () => {
  it("requires at least five completed launches and reports medians", () => {
    expect(() => parseBenchmarkOptions([...validOptions, "--runs", "4"])).toThrow(/at least 5/);
    expect(() => summarizeBenchmarkRuns([{ launchToPaintMs: 1 }])).toThrow(/At least 5/);
    expect(
      summarizeBenchmarkRuns([
        { launchToPaintMs: 90, rendererToPaintMs: 30 },
        { launchToPaintMs: 10, rendererToPaintMs: 10 },
        { launchToPaintMs: 50, rendererToPaintMs: 20 },
        { launchToPaintMs: 40, rendererToPaintMs: 40 },
        { launchToPaintMs: 80, rendererToPaintMs: 50 },
      ]),
    ).toEqual({
      runs: 5,
      medians: { launchToPaintMs: 50, rendererToPaintMs: 30 },
      observedRuns: { launchToPaintMs: 5, rendererToPaintMs: 5 },
    });
  });

  it("rejects samples with inconsistent or non-finite metrics", () => {
    expect(() =>
      summarizeBenchmarkRuns([
        { launchToPaintMs: 1 },
        { launchToPaintMs: 2, rendererToPaintMs: 2 },
        { launchToPaintMs: 3 },
        { launchToPaintMs: 4 },
        { launchToPaintMs: Number.NaN },
      ]),
    ).toThrow(/finite and consistent/);
  });

  it("accepts only safe opaque chat/workspace identifiers and requires a switch sample", () => {
    const invalidId = [...validOptions];
    invalidId[5] = "private transcript text";
    expect(() =>
      parseBenchmarkOptions(invalidId),
    ).toThrow(/safe opaque ASCII/);
    expect(() => parseBenchmarkOptions(validOptions.slice(0, -2))).toThrow(/switch-chat-id/);
    expect(parseBenchmarkOptions(validOptions).expectedChatId).toBe("chat-mx7gt894-ybbs");
    expect(parseBenchmarkOptions(validOptions).expectedWorkspaceId).toBe("ws_5012c8-vandyke");
    const missingWorkspace = [...validOptions];
    missingWorkspace.splice(missingWorkspace.indexOf("--expected-workspace-id"), 2);
    expect(() => parseBenchmarkOptions(missingWorkspace)).toThrow(/Usage/);
    const sameChatTarget = [...validOptions];
    sameChatTarget[sameChatTarget.length - 1] = "chat-mx7gt894-ybbs";
    expect(() => parseBenchmarkOptions(sameChatTarget)).toThrow(/must differ/);
    expect(() => parseBenchmarkOptions([
      ...validOptions,
      "--switch-workspace-id", "ws_5012c8-vandyke",
    ])).toThrow(/workspace must differ/);
  });

  it("restores the expected workspace before the expected chat after destination samples", async () => {
    const state = { workspaceActive: false, chatActive: false };
    const page = {
      locator(selector) {
        return {
          first() { return this; },
          async count() { return 1; },
          async getAttribute(name) {
            if (name !== "data-active") return null;
            return String(selector.includes("data-workspace-id") ? state.workspaceActive : state.chatActive);
          },
        };
      },
    };
    const switches = [];
    await restoreExpectedLocation(page, {
      expectedWorkspaceId: "ws-expected",
      expectedChatId: "chat-expected",
      timeoutMs: 100,
    }, async (_page, target) => {
      switches.push(target);
      if (target.kind === "workspace") {
        state.workspaceActive = true;
        state.chatActive = true;
      }
      return { status: "observed" };
    });
    expect(switches).toEqual([{ kind: "workspace", id: "ws-expected" }]);
  });

  it("keeps missing stages null and reports how many runs observed each metric", () => {
    expect(summarizeBenchmarkRuns([
      { stageMs: 1 },
      { stageMs: null },
      { stageMs: 3 },
      { stageMs: null },
      { stageMs: 5 },
    ])).toEqual({ runs: 5, medians: { stageMs: 3 }, observedRuns: { stageMs: 3 } });
  });

  it("reports independent common-clock stage spans and their interval intersection without summing them", () => {
    const mark = (name: string, epochMs: number, chatId?: string) => ({
      name,
      entryType: "mark",
      startTime: epochMs - 10_000,
      duration: 0,
      detail: { epochMs, ...(chatId ? { chatId } : {}) },
    });
    const chatId = "chat-mx7gt894-ybbs";
    const renderer = {
      timeOrigin: 10_000,
      sequence: 7,
      entries: [
        mark(TRANSCRIPT_MARKS.rendererBoot, 100),
        mark(TRANSCRIPT_MARKS.cachePaint, 150, chatId),
        mark(TRANSCRIPT_MARKS.bridgeReady, 180, chatId),
        mark(TRANSCRIPT_MARKS.authoritativeWindow, 220, chatId),
        mark(TRANSCRIPT_MARKS.firstVisiblePaint, 150, chatId),
        mark(TRANSCRIPT_MARKS.authoritativePaint, 300, chatId),
        { name: TRANSCRIPT_MARKS.rendererToAuthoritativePaint, entryType: "measure", duration: 200,
          detail: { chatId, sequence: 7 } },
        { name: TRANSCRIPT_MARKS.paintProbeOverhead, entryType: "mark", startTime: 200,
          detail: { chatId, scanCount: 1, rowsScanned: 4, scanMs: 1.5, observerCallbacks: 3,
            scheduleCalls: 4, lifetimeMs: 18, observerRetired: true, completed: true } },
        { name: TRANSCRIPT_MARKS.paintProbeOverhead, entryType: "mark", startTime: 220,
          detail: { chatId: "chat-mx7gtyvp-hp1t", scanCount: 2, rowsScanned: 6, scanMs: 4,
            observerCallbacks: 4, scheduleCalls: 5, lifetimeMs: 24, observerRetired: true, completed: false } },
      ],
    };
    const main = {
      timeOrigin: 9_000,
      entries: [
        mark("zeros:main:process-start", 80),
        mark("zeros:main:window-shown", 120),
      ],
    };
    const { metrics, timestampsEpochMs } = deriveRun(70, renderer, main, [], chatId);
    expect(metrics).toMatchObject({
      processStartToWindowShownMs: 40,
      windowShownToRendererBootMs: -20,
      rendererBootToCachePaintMs: 50,
      rendererBootToBridgeReadyMs: 80,
      bridgeReadyToAuthoritativeWindowMs: 40,
      authoritativeWindowToAuthoritativePaintMs: 80,
      rendererBootToAuthoritativeWindowMs: 120,
      rendererBootToAuthoritativePaintMs: 200,
      rendererCacheBridgeIntervalIntersectionMs: 50,
      paintProbeScanMs: 1.5,
    });
    expect(deriveRun(70, renderer, main, [], chatId).paintProbeOverhead).toMatchObject({
      events: 2,
      retiredObservers: 2,
      completedWitnesses: 1,
      scans: 3,
      rowsScanned: 10,
      scanMs: 5.5,
      observerCallbacks: 7,
      scheduleCalls: 9,
      observerEvents: [
        { chatId, lifetimeMs: 18 },
        { chatId: "chat-mx7gtyvp-hp1t", lifetimeMs: 24 },
      ],
    });
    expect(timestampsEpochMs).toMatchObject({ launchRequest: 70, processStart: 80, rendererBoot: 100 });
    expect(commonStartIntervalIntersectionMs(null, 180, 100)).toBe(null);
  });

  it("leaves absent common-clock stages null", () => {
    const chatId = "chat-mx7gt894-ybbs";
    const mark = (name: string, epochMs: number, id?: string) => ({
      name,
      entryType: "mark",
      startTime: epochMs,
      detail: { epochMs, ...(id ? { chatId: id } : {}) },
    });
    const run = deriveRun(70, {
      timeOrigin: 10_000,
      sequence: null,
      entries: [mark(TRANSCRIPT_MARKS.rendererBoot, 100)],
    }, {
      timeOrigin: 9_000,
      entries: [mark("zeros:main:process-start", 80)],
    }, [], chatId);
    expect(run.metrics.bridgeReadyToAuthoritativeWindowMs).toBe(null);
    expect(run.metrics.rendererBootToAuthoritativePaintMs).toBe(null);
    expect(run.metrics.rendererCacheBridgeIntervalIntersectionMs).toBe(null);
    expect(run.timestampsEpochMs.windowShown).toBe(null);
  });

  it("summarizes repeated destination-frame switches independently", () => {
    const samples = [
      ...[10, 20, 30, 40, 50].map((value) => ({ targetKind: "workspace", targetId: "ws_95966e-cardinal", clickToDestinationFrameMs: value })),
      ...[100, null, 120, null, 140].map((value) => ({ targetKind: "workspace", targetId: "ws_5012c8-vandyke", clickToDestinationFrameMs: value })),
    ];
    expect(summarizeSwitchSamples(samples)).toEqual([
      {
        targetKind: "workspace",
        targetId: "ws_95966e-cardinal",
        runs: 5,
        medians: { clickToDestinationFrameMs: 30 },
        observedRuns: { clickToDestinationFrameMs: 5 },
      },
      {
        targetKind: "workspace",
        targetId: "ws_5012c8-vandyke",
        runs: 5,
        medians: { clickToDestinationFrameMs: 120 },
        observedRuns: { clickToDestinationFrameMs: 3 },
      },
    ]);
  });
});
