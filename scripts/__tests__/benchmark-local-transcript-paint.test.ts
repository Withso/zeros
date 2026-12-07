import { describe, expect, it } from "vitest";
import {
  deriveRun,
  commonStartIntervalIntersectionMs,
  measureSwitch,
  parseBenchmarkOptions,
  summarizeScrollBackSamples,
  restoreExpectedLocation,
  snapshotStartupTimelines,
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

  it("restores workspace and chat from live store state after a terminal destination", async () => {
    const state = { workspaceId: "ws-destination", chatId: "chat-terminal" };
    const clicks = [];
    const page = {
      locator(selector) {
        const isWorkspace = selector.includes("data-workspace-id");
        return {
          first() { return this; },
          async count() { return 1; },
          async getAttribute() {
            throw new Error("restoration must not verify DOM active attributes");
          },
          async click() {
            clicks.push(selector);
            if (isWorkspace) {
              state.workspaceId = "ws-expected";
              state.chatId = "chat-after-workspace";
            } else {
              state.chatId = "chat-expected";
            }
          },
        };
      },
      async evaluate() {
        return { ...state };
      },
      async waitForFunction(_predicate, expected) {
        if (expected === null) return;
        if (state.workspaceId !== expected.workspaceId ||
          (expected.verifyChat && state.chatId !== expected.chatId)) {
          throw new Error("store selection was not restored");
        }
      },
    };
    await restoreExpectedLocation(page, {
      expectedWorkspaceId: "ws-expected",
      expectedChatId: "chat-expected",
      timeoutMs: 100,
    });
    expect(clicks).toEqual([
      '[data-workspace-tab="true"][data-workspace-id="ws-expected"]',
      '[data-chat-tab="true"][data-chat-id="chat-expected"]',
    ]);
    expect(state).toEqual({ workspaceId: "ws-expected", chatId: "chat-expected" });
  });

  it("samples a parent tab when its sidebar active attribute disagrees with nested store state", async () => {
    const clicks = [];
    const page = {
      locator(selector) {
        return {
          first() { return this; },
          async count() { return 1; },
          async getAttribute() { return "true"; },
          async click() { clicks.push(selector); },
        };
      },
      async waitForFunction() {},
      async evaluate(_callback, argument) {
        if (argument === undefined) return { workspaceId: "ws-nested", chatId: null };
        if (argument === TRANSCRIPT_MARKS.switchClick) return 0;
        if (argument?.name === TRANSCRIPT_MARKS.switchClick) return { sequence: 7, epochMs: 100 };
        if (argument?.name === TRANSCRIPT_MARKS.switchDestinationFrame) {
          return {
            targetKind: "workspace",
            targetId: "ws-parent",
            switchSequence: 7,
            clickEpochMs: 100,
            frameEpochMs: 150,
            clickToDestinationFrameMs: 50,
            source: "content-revision",
            witness: "dom-frame",
            status: "observed",
          };
        }
        throw new Error("unexpected page.evaluate call");
      },
    };

    await expect(measureSwitch(page, { kind: "workspace", id: "ws-parent" }, 50))
      .resolves.toMatchObject({ targetId: "ws-parent", status: "observed" });
    expect(clicks).toEqual([
      '[data-workspace-tab="true"][data-workspace-id="ws-parent"]',
    ]);
  });

  it("keeps a terminal destination switch sample null when no transcript frame arrives", async () => {
    let waits = 0;
    const page = {
      locator() {
        return {
          first() { return this; },
          async count() { return 1; },
          async getAttribute() { return "false"; },
          async click() {},
        };
      },
      async evaluate(_callback, argument) {
        if (argument === undefined) return { workspaceId: "ws-source", chatId: "chat-source" };
        if (argument === TRANSCRIPT_MARKS.switchClick) return 0;
        return { sequence: 5, epochMs: 1_000 };
      },
      async waitForFunction() {
        waits += 1;
        if (waits === 3) throw new Error("terminal destination has no transcript frame");
      },
    };

    await expect(measureSwitch(page, { kind: "chat", id: "chat-terminal" }, 50)).resolves.toMatchObject({
      targetKind: "chat",
      targetId: "chat-terminal",
      switchSequence: 5,
      clickToDestinationFrameMs: null,
      status: "destination-frame-missing",
    });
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

  it("does not backfill cold-start paint from a post-interaction restore", () => {
    const chatId = "chat-mx7gt894-ybbs";
    const mark = (name: string, epochMs: number, id?: string, extra: Record<string, unknown> = {}) => ({
      name,
      entryType: "mark",
      startTime: epochMs - 10_000,
      duration: 0,
      detail: { epochMs, ...(id ? { chatId: id } : {}), ...extra },
    });
    const renderer = {
      timeOrigin: 10_000,
      sequence: 1,
      entries: [
        mark(TRANSCRIPT_MARKS.rendererBoot, 100),
        mark(TRANSCRIPT_MARKS.paintProbeOverhead, 110, chatId, {
          scanCount: 1, rowsScanned: 2, scanMs: 1, observerRetired: true, completed: false, switchSequence: null,
        }),
      ],
    };
    const main = { timeOrigin: 9_000, entries: [mark("zeros:main:process-start", 80)] };
    const startup = snapshotStartupTimelines(renderer, main, false);

    renderer.entries.push(mark(TRANSCRIPT_MARKS.authoritativePaint, 500, chatId));
    renderer.entries.push(mark(TRANSCRIPT_MARKS.paintProbeOverhead, 510, chatId, {
      scanCount: 2, rowsScanned: 4, scanMs: 3, observerRetired: true, completed: true, switchSequence: 4,
    }));
    renderer.entries.push(mark(TRANSCRIPT_MARKS.paintProbeOverhead, 520, "chat-destination", {
      scanCount: 1, rowsScanned: 3, scanMs: 2, observerRetired: true, completed: true, switchSequence: 5,
    }));
    main.entries.push(mark("zeros:main:window-shown", 120));

    const lateRun = deriveRun(70, renderer, main, [], chatId, startup.startupWitnessObserved);
    const startupRun = deriveRun(70, startup.renderer, startup.main, [], chatId, startup.startupWitnessObserved);
    expect(startup.startupWitnessObserved).toBe(false);
    expect(Object.values(lateRun.metrics).every((value) => value === null)).toBe(true);
    expect(Object.values(startupRun.metrics).every((value) => value === null)).toBe(true);
    expect(startupRun.paintProbeOverhead).toMatchObject({ events: 1, scans: 1, rowsScanned: 2, scanMs: 1 });
    expect(startupRun.raw.rendererMarks).not.toContainEqual(expect.objectContaining({
      name: TRANSCRIPT_MARKS.paintProbeOverhead,
      detail: expect.objectContaining({ switchSequence: 4 }),
    }));
    expect(startupRun.raw.rendererMarks).not.toContainEqual(expect.objectContaining({
      name: TRANSCRIPT_MARKS.authoritativePaint,
      detail: expect.objectContaining({ epochMs: 500 }),
    }));
    expect(lateRun.raw.rendererMarks).toContainEqual(expect.objectContaining({
      name: TRANSCRIPT_MARKS.authoritativePaint,
      detail: expect.objectContaining({ epochMs: 500 }),
    }));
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

  it("validates and summarizes the optional scroll-back pass", () => {
    expect(parseBenchmarkOptions(validOptions).scrollBackStepPx).toBeUndefined();
    expect(parseBenchmarkOptions([...validOptions, "--scroll-back-step", "80"]).scrollBackStepPx).toBe(80);
    for (const step of ["0", "1.5", "5000"])
      expect(() => parseBenchmarkOptions([...validOptions, "--scroll-back-step", step])).toThrow(/scroll-back-step/);
    const sample = (topWaitMs: number, blankFrames: number) => ({ status: "complete", topWaitMs, blankFrames, frameP95Ms: 18, frameMaxMs: 34 });
    expect(summarizeScrollBackSamples([sample(17, 0), sample(33, 2), sample(18, 0), { status: "timeout" }])).toEqual({
      runs: 4,
      completeRuns: 3,
      medians: { topWaitMs: 18, blankFrames: 0, frameP95Ms: 18, frameMaxMs: 34 },
      maxBlankFrames: 2,
    });
  });
});

