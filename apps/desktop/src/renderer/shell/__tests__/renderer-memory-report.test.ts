// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { RENDERER_MEMORY_COUNTS_REQUEST_EVENT } from "../../../../shared/renderer-memory";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { useWorkspaceStore } from "../../state/workspace-store";
import { useTerminalStore } from "../terminal/terminal-store";
import { collectRendererMemoryCounts, installRendererMemoryReports, trackCanvasContexts } from "../renderer-memory-report";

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

it("counts live canvas contexts by kind, the renderer of each terminal view and hidden surfaces by kind", () => {
  type Fake = { kind?: string };
  const prototype = { getContext(this: Fake, kind: string) {
    if (this.kind && this.kind !== kind) return null;
    this.kind = kind;
    return { lost: false, isContextLost() { return this.lost; } };
  } };
  trackCanvasContexts(prototype);
  trackCanvasContexts(prototype);
  document.body.innerHTML = `
    <div class="xterm" id="webgl"><canvas></canvas></div>
    <div class="xterm" id="canvas"><canvas></canvas></div>
    <div class="xterm"><div class="xterm-rows"></div></div>
    <div inert><div class="xterm"></div><iframe></iframe><div class="cm-editor"></div><canvas id="hidden"></canvas></div>
    <canvas id="webgl2"></canvas><canvas id="lost"></canvas><canvas id="unused"></canvas>`;
  const canvas = (id: string) => (document.querySelector(`#${id} canvas`) ?? document.getElementById(id)) as unknown as Fake;
  const getContext = (id: string, kind: string) => prototype.getContext.call(canvas(id), kind);
  getContext("webgl", "webgl");
  getContext("webgl", "2d");
  getContext("canvas", "2d");
  getContext("webgl2", "webgl2");
  getContext("lost", "webgl")!.lost = true;
  getContext("hidden", "2d");
  // A detached WebGL canvas is not in the document but was created.
  prototype.getContext.call({}, "experimental-webgl");

  expect(collectRendererMemoryCounts()).toMatchObject({
    canvases: 6, webglContexts: 1, webgl2Contexts: 1, canvas2dContexts: 2, webglContextsCreated: 4,
    terminalViews: 4, terminalViewsWebgl: 1, terminalViewsCanvas: 1, terminalViewsDom: 2,
    hiddenRetainedSurfaces: 1, hiddenTerminalViews: 1, hiddenIframes: 1, hiddenEditors: 1, hiddenCanvases: 1,
  });
});

it("keeps getContext's arguments, result, exceptions and arity, and wraps a prototype once", () => {
  const context = { isContextLost: () => false };
  const original = vi.fn(function getContext(this: unknown, kind: string, _options?: unknown) {
    if (kind === "throw") throw new TypeError("native failure");
    return kind === "none" ? null : context;
  });
  const prototype = { getContext: original };
  trackCanvasContexts(prototype);
  const wrapped = prototype.getContext;
  trackCanvasContexts(prototype);
  expect(prototype.getContext).toBe(wrapped);
  expect(wrapped).not.toBe(original);
  expect(wrapped.length).toBe(original.length);
  expect(wrapped.name).toBe("getContext");

  const canvas = {}, options = { alpha: false };
  expect(wrapped.call(canvas, "webgl2", options)).toBe(context);
  expect(original).toHaveBeenCalledTimes(1);
  expect(original.mock.contexts[0]).toBe(canvas);
  expect(original.mock.calls[0]).toEqual(["webgl2", options]);
  expect(wrapped.call({}, "none")).toBeNull();
  expect(() => wrapped.call({}, "throw")).toThrow(new TypeError("native failure"));
  expect(original).toHaveBeenCalledTimes(3);
});

it("adds the renderer's process memory split and script cache when supplied, zero otherwise", () => {
  expect(collectRendererMemoryCounts()).toMatchObject({ processPrivateBytes: 0, processSharedBytes: 0, processResidentBytes: 0, scriptCacheBytes: 0 });
  (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__ = { invoke: async () => true, on: () => () => {},
    memoryBreakdown: () => ({ scriptCacheBytes: 9_000 }) };
  expect(collectRendererMemoryCounts(document, { processPrivateBytes: 600, processSharedBytes: 1_400, processResidentBytes: 0 }))
    .toMatchObject({ processPrivateBytes: 600, processSharedBytes: 1_400, processResidentBytes: 0, scriptCacheBytes: 9_000 });
});

it("answers main's request with its id after reading the process memory split, without a timer of its own", async () => {
  const handlers = new Map<string, (payload: unknown) => void>();
  const invoke = vi.fn(async () => true);
  (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__ = { invoke, on: (name: string, handler: (payload: unknown) => void) => {
    handlers.set(name, handler); return () => {}; },
  processMemory: async () => ({ processPrivateBytes: 600, processSharedBytes: 1_400, processResidentBytes: -1 }) };
  installRendererMemoryReports();
  await vi.waitFor(() => expect(handlers.has(RENDERER_MEMORY_COUNTS_REQUEST_EVENT)).toBe(true));
  handlers.get(RENDERER_MEMORY_COUNTS_REQUEST_EVENT)!({ step: 3, id: 7, reason: "periodic" });
  handlers.get(RENDERER_MEMORY_COUNTS_REQUEST_EVENT)!({ step: 3 });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  expect(invoke).toHaveBeenCalledWith("renderer_memory_report", expect.objectContaining({ step: 3, id: 7,
    counts: expect.objectContaining({ processPrivateBytes: 600, processSharedBytes: 1_400, processResidentBytes: 0 }) }));
});
