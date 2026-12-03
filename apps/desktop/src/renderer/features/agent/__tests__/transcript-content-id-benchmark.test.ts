// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const benchmarkWindow = window as Window & {
  __ZEROS_TRANSCRIPT_PAINT_BENCHMARK__?: true;
};

let previousBenchmarkFlag: true | undefined;

beforeEach(() => {
  previousBenchmarkFlag = benchmarkWindow.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__;
});

afterEach(() => {
  benchmarkWindow.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ = previousBenchmarkFlag;
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function renderContentId(benchmarkEnabled: boolean): Promise<string | null | undefined> {
  vi.resetModules();
  benchmarkWindow.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ = benchmarkEnabled ? true : undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { TurnContainer } = await import("../turn-container");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  try {
    React.act(() => root.render(React.createElement(TurnContainer, {
      turn: { userPrompt: { id: "prompt-id" }, events: [] } as never,
      isActive: false,
      deferContent: false,
      initialContent: true,
      surfaceActive: true,
      scrollRoot: null,
      children: React.createElement("span", null, "prompt"),
    })));
    return host.querySelector(".zeros-agent-turn")?.getAttribute("data-transcript-content-id");
  } finally {
    React.act(() => root.unmount());
    host.remove();
  }
}

describe("transcript content ID benchmark gating", () => {
  it("omits content IDs when benchmarking is disabled", async () => {
    expect(await renderContentId(false)).toBeNull();
  });

  it("preserves content IDs when benchmarking is enabled", async () => {
    expect(await renderContentId(true)).toBe("prompt-id");
  });
});
