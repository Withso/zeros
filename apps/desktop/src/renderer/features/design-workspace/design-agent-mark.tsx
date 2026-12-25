// PURPOSE: What an agent does, said where it happens in the new Design tab: at
// the end of the frame's name, or at the page's name when that is out of view.

import type { DesignPageSummary } from "@zeros/protocol/design-pages";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { cn } from "../../shared/ui/cn";
import { RunStream } from "../../shared/ui/loading/run-stream";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Tooltip } from "../../shared/ui/primitives";
import { openFilePill } from "../../shell/workbench/file-pill-navigation";
import { openSession } from "../../state/open-session";
import { useActiveChatId, useWorkspaceStore } from "../../state/workspace-store";
import { focusLiveChatComposer } from "../agent/composer-file-attachment-delivery";
import { useCanvasComposerOpen } from "../agent/canvas-composer-slot";
import { awaitingKindOfChat, useSessionsStore } from "../agent/sessions-store";
import { designAgentDraftLabel, designAgentRevealTarget, useDesignAgentActivity, type DesignAgentRevealTarget } from "./design-agent-drafts";
import { designFrameNameShows, observeDesignCanvasPaint } from "./design-canvas-camera";
import type { DesignCanvasRect } from "./design-canvas-math";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import {
  designAgentDraftsByFile, forgetDesignAgentChange, noteDesignAgentChat, useDesignAgentChanged, useDesignAgentChatStore, useDesignAgentDraftStore, type DesignAgentDraftEntry,
} from "./state/design-agent-drafts";
import type { DesignFrameView } from "./state/design-frame-view";

/** The conversation, where a question of the agent stands too. */
function openAgentChat(chatId: string | null): void {
  const { chats, dispatch } = useWorkspaceStore.getState();
  if (!chatId || !chats.some((chat) => chat.id === chatId)) return;
  openSession(dispatch, chatId);
  requestAnimationFrame(() => focusLiveChatComposer(chatId));
}

const isWaiting = (chatId: string | null) => (state: Parameters<typeof awaitingKindOfChat>[0]): boolean =>
  chatId !== null && awaitingKindOfChat(state, chatId) !== null;

/** The chat's name; null when it isn't there anymore. */
function useChatTitle(chatId: string | null): string | null {
  return useWorkspaceStore((state) => {
    const chat = chatId ? state.chats.find(({ id }) => id === chatId) : undefined;
    return chat ? chat.title?.trim() || "The agent" : null;
  });
}

type MarkState = "working" | "waiting" | "changed";
type MarkProps = Omit<React.ComponentPropsWithoutRef<typeof Button>, "variant" | "type"> & { state: MarkState; label: string };

const markClass = (state: MarkState, className: string | undefined) => cn("pointer-events-auto flex shrink-0 items-center gap-1 rounded-none border-0 p-0 text-2xxs leading-4 hover:bg-transparent",
  state === "waiting" ? "text-orange-text" : "text-fg3 hover:text-fg2", className);

function MarkWords({ state, children }: { state: MarkState; children?: React.ReactNode }) {
  const words = state === "waiting" ? "Waiting for you" : state === "changed" ? "Changed" : children;
  return (
    <>
      <span aria-hidden className="flex h-4 w-3 shrink-0 items-center justify-center">
        {state === "working" ? <RunStream size={11} /> : <span className="size-1.5 rounded-full bg-current" />}
      </span>
      {words ? <span className="shrink-0">{words}</span> : null}
    </>
  );
}

/** A small sign and plain words behind a name, no box. */
const DesignAgentMark = React.forwardRef<HTMLButtonElement, MarkProps>(function DesignAgentMark({ state, label, children, className, ...props }, ref) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="accent"
      data-design-agent-mark={state}
      aria-label={label}
      className={markClass(state, className)}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      {...props}
    >
      <MarkWords state={state}>{children}</MarkWords>
    </Button>
  );
});

/** In the line of a name the sign always has its place; words that don't fit
 * beside it wrap below the line, out of sight. The frame's own name goes last. */
const IN_NAME_LINE = "ml-1.5 h-4 min-w-3 shrink-[9999] flex-wrap content-start justify-start gap-y-0 overflow-hidden";
/** How wide a frame is on the screen for "Waiting for you" to fit there. */
const WAITING_WORDS_MIN_PIXELS = 160;
/** From that width on these words stay, and a long name is cut instead. */
const WAITING_WORDS_STAY = { width: "6.25rem", minWidth: `clamp(0.75rem, calc((100% - ${WAITING_WORDS_MIN_PIXELS - 1}px) * 999), 6.25rem)` };

/** Behind the name of a frame, or of one that is just being written. */
export function DesignAgentFrameMark({ workspaceId, folder, directory, file, selected }: {
  workspaceId: string;
  folder: string | null;
  directory: string | undefined;
  file: string;
  selected: boolean;
}) {
  const path = `${directory ?? ""}/${file}`;
  // The chat that writes it, and whether another one writes here too.
  const writing = useDesignAgentDraftStore((state) => {
    const drafts = [...designAgentDraftsByFile(state.byWorkspace[workspaceId] ?? {}, directory).values()].filter(({ savedAt }) => savedAt === null);
    const own = drafts.find(({ draft }) => draft.file === file);
    return own ? `${new Set(drafts.map(({ draft }) => draft.chatId)).size > 1 ? "+" : "="}${own.draft.chatId ?? ""}` : null;
  });
  const chatId = writing?.slice(1) || null, title = useChatTitle(chatId), waiting = useSessionsStore(isWaiting(chatId));
  const changed = useDesignAgentChanged(workspaceId, path);
  // Selected and left again, the frame was looked at.
  const wasSelected = useRef(selected);
  useEffect(() => {
    if (wasSelected.current && !selected) forgetDesignAgentChange(workspaceId, path);
    wasSelected.current = selected;
  }, [path, selected, workspaceId]);

  if (writing !== null) {
    // Without a chat to open it only says what happens.
    if (!title) return (
      <Tooltip label="An agent works here" side="top">
        <span role="img" aria-label="An agent works here" data-design-agent-mark="working" className={markClass("working", IN_NAME_LINE)}><MarkWords state="working" /></span>
      </Tooltip>
    );
    return (
      <Tooltip label={waiting ? "Waiting for you. Answer in the chat" : title} side="top">
        <DesignAgentMark state={waiting ? "waiting" : "working"} label={waiting ? "The agent waits for you" : `${title} works here`}
          className={IN_NAME_LINE} style={waiting ? WAITING_WORDS_STAY : undefined} onClick={() => openAgentChat(chatId)}>
          {writing.startsWith("+") ? <span className="block max-w-32 truncate">{title}</span> : null}
        </DesignAgentMark>
      </Tooltip>
    );
  }
  return changed ? (
    <Tooltip label="Changed. See the changes" side="top">
      <DesignAgentMark state="changed" label="Changed by the agent. See the changes" className={IN_NAME_LINE} disabled={!folder}
        onClick={() => {
          forgetDesignAgentChange(workspaceId, path);
          if (folder) openFilePill(folder, path, "changes");
        }} />
    </Tooltip>
  ) : null;
}

interface PageMarkProps {
  workspaceId: string;
  directory: string | undefined;
  pages: readonly DesignPageSummary[] | undefined;
  activePageId: string | null | undefined;
  frames: readonly DesignFrameView[];
  active: boolean;
  zoomActionsRef: RefObject<DesignCanvasZoomActions | null>;
}

/** Behind the name of the page: what no frame in view can say. */
export function DesignAgentPageMark({ zoomActionsRef, ...input }: PageMarkProps) {
  const { workspaceId, frames, active } = input;
  const reveal = React.useCallback(({ files, rects, pageId }: DesignAgentRevealTarget) =>
    zoomActionsRef.current?.revealFrames?.({ files, rects, ...(pageId ? { pageId } : {}) }), [zoomActionsRef]);
  const { entries, context, placements } = useDesignAgentActivity({ ...input, onReveal: reveal });
  const working = useMemo(() => active ? entries.filter(({ savedAt }) => savedAt === null) : [], [active, entries]);
  // A chat asked on the canvas draws here, also before its first frame.
  const activeChatId = useActiveChatId(), asking = useCanvasComposerOpen(workspaceId), chats = useDesignAgentChatStore((state) => state.byWorkspace[workspaceId]);
  useEffect(() => {
    if (asking && activeChatId) noteDesignAgentChat(workspaceId, activeChatId);
  }, [activeChatId, asking, workspaceId]);
  const waitingChat = useSessionsStore((state) => (active && chats?.find((chatId) => isWaiting(chatId)(state))) || null);
  const places = useMemo(() => working.flatMap(({ draft: { id, file, chatId } }) => {
    const rect = frames.find((frame) => frame.file === file && frame.kind !== "text") ?? context.ghosts.find(({ entry }) => entry.draft.id === id)?.rect;
    return rect ? [{ id, rect, minWidth: waitingChat && chatId === waitingChat ? WAITING_WORDS_MIN_PIXELS : 0 }] : [];
  }), [context, frames, waitingChat, working]);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const inView = useNamesInView(anchorRef, places);
  const unseen = working.filter(({ draft }) => !inView.includes(draft.id));
  const go = (entry: DesignAgentDraftEntry) => {
    const target = designAgentRevealTarget(entry, context, placements);
    if (target) reveal(target);
    else openAgentChat(entry.draft.chatId ?? null);
  };

  const mark = () => {
    if (waitingChat && !working.some(({ draft }) => draft.chatId === waitingChat && inView.includes(draft.id))) return (
      <Tooltip label="Answer in the chat" side="bottom">
        <DesignAgentMark state="waiting" label="The agent waits for you" className="h-7 px-1.5 text-xs" onClick={() => openAgentChat(waitingChat)} />
      </Tooltip>
    );
    const [first, ...others] = unseen;
    if (!first) return null;
    const name = designAgentDraftLabel(first, context);
    if (!others.length) return (
      <Tooltip label={`Writing ${name}`} side="bottom">
        <DesignAgentMark state="working" label={`The agent writes ${name}. Show it`} className="h-7 px-1.5 text-xs" onClick={() => go(first)} />
      </Tooltip>
    );
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <DesignAgentMark state="working" label={`The agent writes ${unseen.length} files`} className="h-7 px-1.5 text-xs">
            <span className="tabular-nums">{unseen.length}</span>
          </DesignAgentMark>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" align="start" className="max-w-sm">
          {unseen.map((entry) => (
            <DropdownMenuItem key={entry.draft.id} onSelect={() => go(entry)}>
              <span className="min-w-0 flex-1 truncate">{designAgentDraftLabel(entry, context)}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };
  return <span ref={anchorRef} data-design-agent-activity="" className="contents">{mark()}</span>;
}

const NONE: readonly string[] = [];
/** The corners stand over the first pixels of the canvas, the bar over the last. */
const COVERED_EDGE_PIXELS = 44;
/** So much of the line is needed for a name with the sign behind it. */
const NAME_LINE_PIXELS = 96;

/** Whose name line can be read right now, with what stands at its end. Answers
 * again only when that changes for one, never while the canvas just moves. */
function useNamesInView(anchor: RefObject<HTMLElement>, places: readonly { id: string; rect: DesignCanvasRect; minWidth: number }[]): readonly string[] {
  const [seen, setSeen] = useState(NONE);
  useLayoutEffect(() => {
    const world = anchor.current?.closest("[data-design-workspace-surface]")?.querySelector<HTMLDivElement>("[data-design-canvas-world]");
    if (!world || !places.length) {
      setSeen(NONE);
      return;
    }
    return observeDesignCanvasPaint(world, ({ zoom, panX, panY }, size) => {
      const next = places.flatMap(({ id, rect, minWidth }) => {
        const left = rect.x * zoom + panX, bottom = rect.y * zoom + panY - 4, width = rect.width * zoom;
        return left >= 0 && left + Math.min(width, NAME_LINE_PIXELS) <= size.width &&
          bottom - 16 >= COVERED_EDGE_PIXELS && bottom <= size.height - COVERED_EDGE_PIXELS &&
          width >= minWidth && designFrameNameShows(width, world.childElementCount) ? [id] : [];
      });
      setSeen((current) => current.join() === next.join() ? current : next);
    });
  }, [anchor, places]);
  return seen;
}
