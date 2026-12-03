// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalTranscriptPaintProbeMount } from "../local-transcript-paint-probe";
import { transcriptBenchmarkRootMetadata } from "../transcript-benchmark-metadata";
import { TurnContainer, type Turn } from "../turn-container";

describe("local transcript benchmark instrumentation", () => {
  let root: Root;
  let host: HTMLDivElement;
  let previousBenchmarkFlag: true | undefined;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    previousBenchmarkFlag = window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__;
    window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ = undefined;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ = previousBenchmarkFlag;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps memoized turn renders stable across a window shift with benchmarking off", () => {
    const turn = { userPrompt: null, events: [] } as unknown as Turn;
    const renderContent = vi.fn(() => h("span", null, "content"));
    const renderWindow = (windowVersion: number) => {
      const benchmarkEnabled = window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ === true;
      return h("div", {
        className: "zeros-agent-messages",
        ...transcriptBenchmarkRootMetadata(benchmarkEnabled, windowVersion, windowVersion),
      }, h(TurnContainer, {
        turn,
        isActive: false,
        deferContent: false,
        initialContent: true,
        surfaceActive: true,
        scrollRoot: null,
        children: renderContent,
      }));
    };

    act(() => root.render(renderWindow(1)));
    act(() => root.render(renderWindow(2)));

    expect(renderContent).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".zeros-agent-messages")?.hasAttribute("data-transcript-window-version")).toBe(false);
    expect(host.querySelector(".zeros-agent-messages")?.hasAttribute("data-transcript-content-revision")).toBe(false);
    expect(host.querySelector(".zeros-agent-turn")?.hasAttribute("data-transcript-window-version")).toBe(false);
    expect(host.querySelector(".zeros-agent-turn")?.hasAttribute("data-transcript-content-revision")).toBe(false);
  });

  it("does not create observers or animation-frame work while the probe is disabled", () => {
    const performanceObserver = vi.fn();
    const mutationObserver = vi.fn();
    const resizeObserver = vi.fn();
    const requestAnimationFrame = vi.fn(() => 1);
    vi.stubGlobal("PerformanceObserver", performanceObserver);
    vi.stubGlobal("MutationObserver", mutationObserver);
    vi.stubGlobal("ResizeObserver", resizeObserver);
    vi.stubGlobal("requestAnimationFrame", requestAnimationFrame);

    act(() => root.render(h(LocalTranscriptPaintProbeMount, {
      enabled: window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ === true,
      chatId: "local-chat",
      folder: "/local/workspace",
      active: true,
      scrollRoot: null,
      transcriptState: "loading",
      transcriptPresentation: null,
      windowVersion: 0,
      acceptedRevision: null,
    })));

    expect(performanceObserver).not.toHaveBeenCalled();
    expect(mutationObserver).not.toHaveBeenCalled();
    expect(resizeObserver).not.toHaveBeenCalled();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(host.childNodes).toHaveLength(0);
  });
});
