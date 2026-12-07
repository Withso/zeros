// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { useWorkspaceStore } from "../../state/workspace-store";
import { useTerminalStore } from "../terminal/terminal-store";
import { collectRendererMemoryCounts } from "../renderer-memory-report";

afterEach(() => { document.body.innerHTML = ""; delete (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__; });

it("counts what the renderer holds, with outermost hidden retained surfaces only", () => {
  const sessions = useSessionsStore.getState().sessions;
  useSessionsStore.setState({ sessions: {
    a: { ...Object.values(sessions)[0], messages: [{}, {}] },
    b: { ...Object.values(sessions)[0], messages: [] },
  } as never });
  useWorkspaceStore.setState({ chats: [{ id: "c1" }, { id: "c2" }, { id: "c3" }] as never });
  useTerminalStore.setState({ sessions: [{ id: "t1" }] as never });
  document.body.innerHTML = `
    <div inert><div inert><div class="xterm"></div></div></div>
    <div inert><div class="cm-editor"></div></div>
    <div><div class="cm-editor"></div><iframe></iframe></div>`;
  const counts = collectRendererMemoryCounts();
  expect(counts).toMatchObject({ chats: 3, agentSessions: 2, residentTranscripts: 1, messages: 2, terminals: 1,
    terminalViews: 1, editors: 2, iframes: 1, hiddenRetainedSurfaces: 2 });
  expect(Object.values(counts).every(value => Number.isSafeInteger(value) && value >= 0)).toBe(true);
});

it("adds canvas pixels and the preload's native memory, and reads zero when the read is missing or malformed", () => {
  document.body.innerHTML = `<canvas width="300" height="150"></canvas><div inert><canvas width="2000" height="1000"></canvas></div>`;
  expect(collectRendererMemoryCounts()).toMatchObject({ canvases: 2, canvasPixels: 300 * 150 + 2000 * 1000,
    jsHeapTotalBytes: 0, v8MallocedBytes: 0, blinkBytes: 0, imageCacheBytes: 0 });

  const native = { invoke: async () => true, on: () => () => {}, memoryBreakdown: () => ({
    jsHeapTotalBytes: 160 * 1024 ** 2, v8MallocedBytes: 4.4 * 1024 ** 2, blinkBytes: 30 * 1024 ** 2, imageCacheBytes: 12_345 }) };
  (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__ = native;
  expect(collectRendererMemoryCounts()).toMatchObject({ jsHeapTotalBytes: 160 * 1024 ** 2,
    v8MallocedBytes: Math.round(4.4 * 1024 ** 2), blinkBytes: 30 * 1024 ** 2, imageCacheBytes: 12_345 });

  native.memoryBreakdown = () => ({ jsHeapTotalBytes: -1, v8MallocedBytes: Number.NaN, blinkBytes: "1" as never, imageCacheBytes: 0 });
  expect(collectRendererMemoryCounts()).toMatchObject({ jsHeapTotalBytes: 0, v8MallocedBytes: 0, blinkBytes: 0 });
  native.memoryBreakdown = () => { throw new Error("unavailable"); };
  const counts = collectRendererMemoryCounts();
  expect(counts.blinkBytes).toBe(0);
  expect(Object.values(counts).every(value => Number.isSafeInteger(value) && value >= 0)).toBe(true);
});
