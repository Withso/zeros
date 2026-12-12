import {
  RENDERER_MEMORY_COUNTS_REQUEST_EVENT, type RendererMemoryCounts, type RendererMemoryRequest, type RendererProcessMemory,
} from "../../../shared/renderer-memory";
import { useSessionsStore } from "../features/agent/sessions-store";
import { isElectron, nativeInvoke, nativeListen, nativeMemoryBreakdown, nativeProcessMemory } from "../platform/runtime";
import { cloudTranscriptCache, localTranscriptCache } from "../state/local-transcript-cache";
import { useWorkspaceStore } from "../state/workspace-store";
import { useTerminalStore } from "./terminal/terminal-store";

type ContextKind = "webgl" | "webgl2" | "2d" | "other";
interface TrackedContext { kind: ContextKind; context: unknown }
// The DOM cannot say which context a canvas holds without creating one, so record each canvas's first context as it is
// made. Keys are weak: tracking retains no canvas.
const canvasContexts = new WeakMap<object, TrackedContext>();
const trackedPrototypes = new WeakSet<object>();
let webglContextsCreated = 0;

function contextKind(id: unknown): ContextKind {
  if (id === "webgl" || id === "experimental-webgl") return "webgl";
  return id === "webgl2" || id === "2d" ? id : "other";
}

/** Wraps `getContext` to record context kinds for the counts; the call and its result are unchanged. */
export function trackCanvasContexts(prototype: object): void {
  const target = prototype as { getContext?: (...args: unknown[]) => unknown };
  const original = target.getContext;
  if (typeof original !== "function" || trackedPrototypes.has(prototype)) return;
  trackedPrototypes.add(prototype);
  const wrapper = function getContext(this: object, ...args: unknown[]) {
    const context = original.apply(this, args);
    if (context && !canvasContexts.has(this)) {
      const kind = contextKind(args[0]);
      canvasContexts.set(this, { kind, context });
      if (kind === "webgl" || kind === "webgl2") webglContextsCreated += 1;
    }
    return context;
  };
  Object.defineProperty(wrapper, "length", { value: original.length });
  target.getContext = wrapper;
}

function isLost(context: unknown): boolean {
  const check = (context as { isContextLost?: unknown }).isContextLost;
  try { return typeof check === "function" && check.call(context) === true; } catch { return false; }
}

const NO_PROCESS_MEMORY: RendererProcessMemory = { processPrivateBytes: 0, processSharedBytes: 0, processResidentBytes: 0 };
const hiddenCount = (doc: Document, selector: string) => doc.querySelectorAll(`${selector}[inert], [inert] ${selector}`).length;

/** A12: what this renderer holds, for main's step and periodic requests. Counts and byte totals only. Reads the DOM and
 * stores; forces no layout and wakes no hidden surface. */
export function collectRendererMemoryCounts(doc: Document = document, processMemory = NO_PROCESS_MEMORY): RendererMemoryCounts {
  const slots = Object.values(useSessionsStore.getState().sessions);
  const local = localTranscriptCache.memoryStats(), cloud = cloudTranscriptCache.memoryStats();
  // A hidden retained surface is an inert subtree; count the outermost ones only.
  const hidden = [...doc.querySelectorAll("[inert]")].filter(element => !element.parentElement?.closest("[inert]")).length;
  const heap = (performance as Performance & { memory?: { usedJSHeapSize?: unknown } }).memory?.usedJSHeapSize;
  const canvases = [...doc.getElementsByTagName("canvas")];
  const live = { webgl: 0, webgl2: 0, "2d": 0, other: 0 };
  for (const canvas of canvases) {
    const tracked = canvasContexts.get(canvas);
    if (tracked && (tracked.kind === "2d" || !isLost(tracked.context))) live[tracked.kind] += 1;
  }
  const views = [...doc.querySelectorAll(".xterm")];
  const viewRenderers = { webgl: 0, canvas: 0, dom: 0 };
  for (const view of views) {
    const kinds = [...view.getElementsByTagName("canvas")].map(canvas => canvasContexts.get(canvas)?.kind);
    viewRenderers[kinds.includes("webgl") || kinds.includes("webgl2") ? "webgl" : kinds.includes("2d") ? "canvas" : "dom"] += 1;
  }
  return {
    jsHeapBytes: typeof heap === "number" && Number.isSafeInteger(heap) && heap >= 0 ? heap : 0,
    ...nativeMemoryBreakdown(),
    domNodes: doc.getElementsByTagName("*").length,
    chats: useWorkspaceStore.getState().chats.length,
    agentSessions: slots.length,
    residentTranscripts: slots.filter(slot => slot.messages.length > 0).length,
    messages: slots.reduce((total, slot) => total + slot.messages.length, 0),
    transcriptCacheEntries: local.entries + cloud.entries,
    transcriptCacheBytes: local.bytes + cloud.bytes,
    terminals: useTerminalStore.getState().sessions.length,
    terminalViews: views.length,
    editors: doc.querySelectorAll(".cm-editor").length,
    iframes: doc.getElementsByTagName("iframe").length,
    canvases: canvases.length,
    canvasPixels: canvases.reduce((total, canvas) => total + canvas.width * canvas.height, 0),
    hiddenRetainedSurfaces: hidden,
    ...processMemory,
    webglContexts: live.webgl,
    webgl2Contexts: live.webgl2,
    canvas2dContexts: live["2d"],
    webglContextsCreated,
    terminalViewsWebgl: viewRenderers.webgl,
    terminalViewsCanvas: viewRenderers.canvas,
    terminalViewsDom: viewRenderers.dom,
    hiddenTerminalViews: hiddenCount(doc, ".xterm"),
    hiddenIframes: hiddenCount(doc, "iframe"),
    hiddenEditors: hiddenCount(doc, ".cm-editor"),
    hiddenCanvases: hiddenCount(doc, "canvas"),
  };
}

/** Answers main's requests; no timer of its own. */
export function installRendererMemoryReports(): void {
  if (!isElectron()) return;
  if (typeof HTMLCanvasElement !== "undefined") trackCanvasContexts(HTMLCanvasElement.prototype);
  // Main-thread offscreen contexts count toward webglContextsCreated; workers keep their own globals.
  if (typeof OffscreenCanvas !== "undefined") trackCanvasContexts(OffscreenCanvas.prototype);
  void nativeListen<Partial<RendererMemoryRequest>>(RENDERER_MEMORY_COUNTS_REQUEST_EVENT, request => {
    const step = request?.step, id = request?.id;
    if (typeof step !== "number" || typeof id !== "number") return;
    void nativeProcessMemory()
      .then(processMemory => nativeInvoke("renderer_memory_report", { step, id, counts: collectRendererMemoryCounts(document, processMemory) }))
      .catch(() => {});
  });
}
