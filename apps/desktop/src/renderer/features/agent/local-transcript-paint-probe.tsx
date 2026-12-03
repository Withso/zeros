import React, { useEffect, useLayoutEffect, useRef } from "react";
import { isLocalTranscriptChat } from "../../state/local-transcript-cache";
import { useWorkspaceStore } from "../../state/workspace-store";
import {
  localTranscriptPerformance,
  visibleLocalTranscriptTurnIds,
  type PaintRect,
  type TranscriptPaintRow,
} from "./local-transcript-performance";
import type { AgentSessionState } from "./use-agent-session";

type LocalTranscriptPaintProbeProps = {
  chatId: string | null | undefined;
  folder: string | null | undefined;
  active: boolean;
  scrollRoot: HTMLElement | null;
  transcriptState: AgentSessionState["transcriptState"];
  transcriptPresentation: AgentSessionState["transcriptPresentation"];
  windowVersion: number;
  acceptedRevision: number | null;
};

function paintRect(rect: DOMRect): PaintRect {
  return {
    top: rect.top,
    left: rect.left,
    bottom: rect.bottom,
    right: rect.right,
    width: rect.width,
    height: rect.height,
  };
}

function shownThroughScrollRoot(row: HTMLElement, scrollRoot: HTMLElement): boolean {
  let current: HTMLElement | null = row;
  while (current) {
    const style = window.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) === 0) return false;
    if (current === scrollRoot) return true;
    current = current.parentElement;
  }
  return false;
}

function visibleTurnIds(
  scrollRoot: HTMLElement,
  transcript: HTMLElement,
  windowVersion: number,
  acceptedRevision: number | null,
  requireAcceptedRevision: boolean,
) {
  if (
    document.visibilityState !== "visible" ||
    !scrollRoot.isConnected ||
    !transcript.isConnected ||
    scrollRoot.clientWidth <= 0 ||
    scrollRoot.clientHeight <= 0
  ) return { ids: [], rowsScanned: 0 };

  const scrollRect = paintRect(scrollRoot.getBoundingClientRect());
  const windowVersionValue = transcript.dataset.transcriptWindowVersion;
  const renderedWindowVersion = windowVersionValue === undefined ? null : Number(windowVersionValue);
  const revisionValue = transcript.dataset.transcriptContentRevision;
  const renderedAcceptedRevision = revisionValue === undefined ? null : Number(revisionValue);
  if (renderedWindowVersion !== windowVersion || renderedAcceptedRevision !== acceptedRevision) {
    return { ids: [], rowsScanned: 0 };
  }
  const viewportRect: PaintRect = {
    top: 0,
    left: 0,
    bottom: window.innerHeight,
    right: window.innerWidth,
    width: window.innerWidth,
    height: window.innerHeight,
  };
  const rows: TranscriptPaintRow[] = Array.from(
    transcript.querySelectorAll<HTMLElement>("[data-transcript-content-id]"),
  ).map((row) => ({
    checkpointId: row.getAttribute("data-checkpoint-id"),
    contentId: row.getAttribute("data-transcript-content-id"),
    rect: paintRect(row.getBoundingClientRect()),
    deferred: row.hasAttribute("data-transcript-deferred"),
    shown: shownThroughScrollRoot(row, scrollRoot),
    connected: row.isConnected,
  }));
  return {
    ids: visibleLocalTranscriptTurnIds({
      scrollRect,
      viewportRect,
      rows,
      rootWindowVersion: renderedWindowVersion,
      rootAcceptedRevision: renderedAcceptedRevision,
      windowVersion,
      acceptedRevision,
      requireAcceptedRevision,
    }),
    rowsScanned: rows.length,
  };
}

export const LocalTranscriptPaintProbe = React.memo(function LocalTranscriptPaintProbe({
  chatId,
  folder,
  active,
  scrollRoot,
  transcriptState,
  transcriptPresentation,
  windowVersion,
  acceptedRevision,
}: LocalTranscriptPaintProbeProps) {
  const isLocal = !!chatId && isLocalTranscriptChat(chatId, folder);
  const benchmarkEnabled = window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ === true;
  const presentationPresent = !!transcriptPresentation;
  const cachePresentation = transcriptPresentation?.source === "cache";
  const paintContext = JSON.stringify([
    chatId ?? null,
    folder ?? null,
    transcriptState,
    transcriptPresentation?.source ?? null,
    windowVersion,
    acceptedRevision,
  ]);
  const markedPaintContextRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!benchmarkEnabled || !chatId || !isLocal || !active) return;
    let pendingClick: number | null = null;
    let pendingTimeout: number | null = null;
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest("[data-chat-tab],[data-workspace-tab]")) return;
      pendingClick = localTranscriptPerformance.noteSwitchClick(undefined, chatId);
      if (pendingTimeout !== null) window.clearTimeout(pendingTimeout);
      pendingTimeout = window.setTimeout(() => {
        pendingClick = null;
        pendingTimeout = null;
      }, 2_000);
    };
    const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
      if (pendingClick === null || state.activeChatId === previous.activeChatId || !state.activeChatId) return;
      const destination = state.chats.find((chat) => chat.id === state.activeChatId);
      if (destination && isLocalTranscriptChat(destination.id, destination.folder)) {
        localTranscriptPerformance.associateSwitchDestination(pendingClick, destination.id);
      }
      pendingClick = null;
      if (pendingTimeout !== null) window.clearTimeout(pendingTimeout);
      pendingTimeout = null;
    });
    document.addEventListener("click", onClick, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      unsubscribe();
      if (pendingTimeout !== null) window.clearTimeout(pendingTimeout);
    };
  }, [active, benchmarkEnabled, chatId, isLocal]);

  useLayoutEffect(() => {
    if (!benchmarkEnabled || !chatId || !isLocal || !active || !scrollRoot) return;
    if (transcriptState !== "loading" && transcriptState !== "resident") return;
    if (transcriptState === "loading" && !cachePresentation) return;
    if (transcriptState === "resident" && presentationPresent) return;
    if (!localTranscriptPerformance.needsVisiblePaint({
      chatId,
      isLocal,
      active,
      transcriptState,
      presentationPresent,
      cachePresentation,
      windowVersion,
    })) return;

    const transcript = scrollRoot.querySelector<HTMLElement>(".zeros-agent-messages");
    if (!transcript) return;
    if (markedPaintContextRef.current !== paintContext) {
      delete transcript.dataset.localTranscriptPaint;
      markedPaintContextRef.current = paintContext;
    }
    transcript.dataset.localTranscriptBenchmarkChatId = chatId;
    const runSequence = localTranscriptPerformance.runSequence(chatId);
    if (runSequence !== null) transcript.dataset.localTranscriptBenchmarkSequence = String(runSequence);

    let disposed = false;
    let firstFrame = 0;
    let secondFrame = 0;
    let mutationObserver: MutationObserver | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let scanCount = 0;
    let rowsScanned = 0;
    let scanMs = 0;
    let observerCallbacks = 0;
    let scheduleCalls = 0;
    let completedSwitchSequence: number | null = null;
    const startedAt = performance.now();
    let stop: (witnessResult: string | null) => void = () => {};

    const schedule = () => {
      if (disposed) return;
      scheduleCalls += 1;
      if (firstFrame || secondFrame) return;
      firstFrame = window.requestAnimationFrame(() => {
        firstFrame = 0;
        secondFrame = window.requestAnimationFrame(() => {
          secondFrame = 0;
          if (disposed) return;
          const scanStartedAt = performance.now();
          const visible = visibleTurnIds(
            scrollRoot,
            transcript,
            windowVersion,
            acceptedRevision,
            transcriptState === "resident",
          );
          scanMs += performance.now() - scanStartedAt;
          scanCount += 1;
          rowsScanned += visible.rowsScanned;
          const switchSequence = localTranscriptPerformance.switchSequence(chatId);
          const result = localTranscriptPerformance.reportVisiblePaint({
            chatId,
            isLocal,
            active,
            transcriptState,
            presentationPresent,
            cachePresentation,
            visibleTurnIds: visible.ids,
            windowVersion,
          });
          if (result !== "pending") {
            if (result === "switch") completedSwitchSequence = switchSequence;
            if (result === "cache" || result === "authoritative") {
              transcript.dataset.localTranscriptPaint = result;
              transcript.dataset.localTranscriptPaintSequence = String(runSequence ?? "");
            } else if (result === "switch" && switchSequence !== null) {
              transcript.dataset.localTranscriptPaint = cachePresentation ? "cache" : "authoritative";
              transcript.dataset.localTranscriptPaintSequence = String(runSequence ?? "");
              transcript.dataset.localTranscriptSwitchSequence = String(switchSequence);
            }
            stop(result);
          }
        });
      });
    };

    stop = (witnessResult) => {
      if (disposed) return;
      disposed = true;
      const hasWitness = witnessResult === "cache" || witnessResult === "authoritative" || witnessResult === "switch";
      if (firstFrame) window.cancelAnimationFrame(firstFrame);
      if (secondFrame) window.cancelAnimationFrame(secondFrame);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      scrollRoot.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", schedule);
      localTranscriptPerformance.recordPaintProbeOverhead(chatId, {
        scanCount,
        rowsScanned,
        scanMs,
        observerCallbacks,
        scheduleCalls,
        lifetimeMs: performance.now() - startedAt,
        observerRetired: true,
        completed: hasWitness,
        witnessResult,
        switchSequence: completedSwitchSequence,
      });
    };

    mutationObserver = new MutationObserver(() => {
      observerCallbacks += 1;
      schedule();
    });
    mutationObserver.observe(transcript, {
      attributes: true,
      attributeFilter: [
        "data-checkpoint-id",
        "data-transcript-content-id",
        "data-transcript-window-version",
        "data-transcript-content-revision",
        "data-transcript-deferred",
      ],
      childList: true,
      subtree: true,
    });
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        observerCallbacks += 1;
        schedule();
      });
      resizeObserver.observe(scrollRoot);
      resizeObserver.observe(transcript);
    }
    scrollRoot.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    document.addEventListener("visibilitychange", schedule);
    schedule();

    return () => stop(null);
  }, [
    active,
    benchmarkEnabled,
    cachePresentation,
    chatId,
    isLocal,
    paintContext,
    presentationPresent,
    scrollRoot,
    transcriptState,
    acceptedRevision,
    windowVersion,
  ]);

  return null;
});

export function LocalTranscriptPaintProbeMount({
  enabled,
  ...props
}: LocalTranscriptPaintProbeProps & { enabled: boolean }) {
  if (!enabled) return null;
  return <LocalTranscriptPaintProbe {...props} />;
}
