import { stageSelectedElementsInComposer } from "../browser/element-composer-staging";
import type { DesignLiveAskAgent } from "./design-canvas-live-page";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppWindow, Sparkles, StickyNote } from "./design-icons";
import { DesignToolbarButton } from "./design-inspector-kit";
import { closeCanvasComposer, openCanvasComposer, useCanvasComposerHostAvailable, useCanvasComposerOpen } from "../agent/canvas-composer-slot";

export function useDesignCanvasAsk(workspaceId: string | null | undefined, active: boolean, focusCanvas: () => void, activeChatId: string | null, escapeCloses = false) {
  // Ask agent: the active chat's composer over the canvas (same chat, same
  // draft). Hidden, the canvas gives it back to the chat column.
  // The chat Ask agent opened for; switching chats closes it rather than
  // pulling another chat's composer onto the canvas mid-click.
  const [askChatId, setAskChatId] = useState<string | null>(null);
  const askRequested = askChatId !== null;
  const [askSlot, setAskSlot] = useState<HTMLDivElement | null>(null);
  // Closing from the toolbar, ⌘L or Escape hands the keyboard back to the
  // canvas, before the composer leaves it.
  const askRefocusRef = useRef(false);
  const askOpen = useCanvasComposerOpen(workspaceId);
  // A subagent tab or a read-only chat has no composer to lend.
  const askHostAvailable = useCanvasComposerHostAvailable(activeChatId);
  useEffect(() => {
    if (askChatId && (askChatId !== activeChatId || !askHostAvailable)) setAskChatId(null);
  }, [activeChatId, askChatId, askHostAvailable]);
  useEffect(() => {
    if (!askChatId || askChatId !== activeChatId || !askHostAvailable || !active || !askSlot || !workspaceId) return;
    openCanvasComposer({ owner: workspaceId, chatId: askChatId, element: askSlot,
      ...(escapeCloses ? { escape: () => { askRefocusRef.current = true; setAskChatId(null); } } : {}) });
    return () => closeCanvasComposer(workspaceId);
  }, [active, activeChatId, askHostAvailable, askChatId, askSlot, escapeCloses, workspaceId]);
  // Bring back in the chat, or hiding the canvas, closes it here too.
  const askWasOpenRef = useRef(false);
  useEffect(() => {
    if (askOpen) askWasOpenRef.current = true;
    else if (askWasOpenRef.current) {
      askWasOpenRef.current = false;
      setAskChatId(null);
    }
  }, [askOpen]);
  useEffect(() => {
    if (askRequested || !askRefocusRef.current) return;
    askRefocusRef.current = false;
    focusCanvas();
  }, [askRequested, focusCanvas]);
  const toggleAsk = useCallback(() => {
    if (askChatId) {
      askRefocusRef.current = true;
      setAskChatId(null);
    } else if (activeChatId && workspaceId && askHostAvailable) {
      setAskChatId(activeChatId);
    }
  }, [activeChatId, askChatId, askHostAvailable, workspaceId]);

  const liveAskAgent = React.useMemo<DesignLiveAskAgent>(() => ({
    disabledReason: !activeChatId ? "Open a chat to ask the agent" : askHostAvailable ? null : "Show the chat's conversation to ask the agent",
    ask: (elements, url) => {
      if (!active || !activeChatId || !workspaceId || !askHostAvailable) return false;
      if (!stageSelectedElementsInComposer({ elements, prompt: "", tabUrl: url, activeChatId }).ok) return false;
      setAskChatId(activeChatId);
      return true;
    },
  }), [active, activeChatId, askHostAvailable, setAskChatId, workspaceId]);

  return { activeChatId, askHostAvailable, askRequested, liveAskAgent, toggleAsk, setAskSlot };
}

export function DesignPageTools({ activeTool, activateTool, itemsUnavailable, workspaceId, activeChatId,
  askHostAvailable, askRequested, toggleAsk }: {
  activeTool: string;
  activateTool(tool: "note" | "live"): void;
  itemsUnavailable?: string | null;
  workspaceId?: string | null;
  activeChatId?: string | null;
  askHostAvailable: boolean;
  askRequested: boolean;
  toggleAsk(): void;
}) {
  return (
    <>
      <DesignToolbarButton
        label="Note tool"
        tooltip={itemsUnavailable ?? "Note"}
        shortcut={itemsUnavailable ? undefined : "⇧N"}
        tooltipSide="top"
        tool
        pressed={activeTool === "note"}
        aria-disabled={itemsUnavailable ? true : undefined}
        aria-keyshortcuts={itemsUnavailable ? undefined : "Shift+N"}
        onClick={() => { if (!itemsUnavailable) activateTool("note"); }}
      >
        <StickyNote />
      </DesignToolbarButton>
      <span className="zd-canvas-toolbar-divider" aria-hidden="true" />
      <DesignToolbarButton
        label="Live page tool"
        tooltip={itemsUnavailable ?? "Live page"}
        tooltipSide="top"
        tool
        pressed={activeTool === "live"}
        aria-disabled={itemsUnavailable ? true : undefined}
        onClick={() => { if (!itemsUnavailable) activateTool("live"); }}
      >
        <AppWindow />
      </DesignToolbarButton>
      <span className="zd-canvas-toolbar-divider" aria-hidden="true" />
      <DesignToolbarButton
        label="Ask agent"
        tooltip={!activeChatId ? "Open a chat to ask the agent" : askHostAvailable ? "Ask agent" : "Show the chat's conversation to ask the agent"}
        shortcut={activeChatId && askHostAvailable ? "⌘L" : undefined}
        tooltipSide="top"
        pressed={askRequested}
        disabled={!activeChatId || !workspaceId || (!askRequested && !askHostAvailable)}
        aria-keyshortcuts="Meta+L"
        data-design-ask-agent=""
        className="zd-canvas-ask-tool"
        onClick={toggleAsk}
      >
        <Sparkles />
        <span>Ask agent</span>
      </DesignToolbarButton>
    </>
  );
}
