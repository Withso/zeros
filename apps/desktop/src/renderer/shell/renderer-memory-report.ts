import { RENDERER_MEMORY_COUNTS_REQUEST_EVENT, type RendererMemoryCounts } from "../../../shared/renderer-memory";
import { useSessionsStore } from "../features/agent/sessions-store";
import { isElectron, nativeInvoke, nativeListen, nativeMemoryBreakdown } from "../platform/runtime";
import { cloudTranscriptCache, localTranscriptCache } from "../state/local-transcript-cache";
import { useWorkspaceStore } from "../state/workspace-store";
import { useTerminalStore } from "./terminal/terminal-store";

/** A12: what this renderer holds when main sees its working set reach a new 256 MB step. Counts and byte totals only. */
export function collectRendererMemoryCounts(doc: Document = document): RendererMemoryCounts {
  const slots = Object.values(useSessionsStore.getState().sessions);
  const local = localTranscriptCache.memoryStats(), cloud = cloudTranscriptCache.memoryStats();
  // A hidden retained surface is an inert subtree; count the outermost ones only.
  const hidden = [...doc.querySelectorAll("[inert]")].filter(element => !element.parentElement?.closest("[inert]")).length;
  const heap = (performance as Performance & { memory?: { usedJSHeapSize?: unknown } }).memory?.usedJSHeapSize;
  const canvases = [...doc.getElementsByTagName("canvas")];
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
    terminalViews: doc.querySelectorAll(".xterm").length,
    editors: doc.querySelectorAll(".cm-editor").length,
    iframes: doc.getElementsByTagName("iframe").length,
    canvases: canvases.length,
    canvasPixels: canvases.reduce((total, canvas) => total + canvas.width * canvas.height, 0),
    hiddenRetainedSurfaces: hidden,
  };
}

/** Answers main's step requests; no timer of its own. */
export function installRendererMemoryReports(): void {
  if (!isElectron()) return;
  void nativeListen<{ step?: unknown }>(RENDERER_MEMORY_COUNTS_REQUEST_EVENT, request => {
    if (typeof request?.step !== "number") return;
    void nativeInvoke("renderer_memory_report", { step: request.step, counts: collectRendererMemoryCounts() }).catch(() => {});
  });
}
