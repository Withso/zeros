// PURPOSE: What an agent does, said where it happens in the new Design tab: at
// the end of the frame's name, or at the page's name when that is out of view.

import type { DesignPageSummary } from "@zeros/protocol/design-pages";
import React, { useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { cn } from "../../shared/ui/cn";
import { RunStream } from "../../shared/ui/loading/run-stream";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Tooltip } from "../../shared/ui/primitives";
import { openFilePill } from "../../shell/workbench/file-pill-navigation";
import { openSession } from "../../state/open-session";
import { useActiveChatId, useWorkspaceStore } from "../../state/workspace-store";
import { focusLiveChatComposer } from "../agent/composer-file-attachment-delivery";
import { awaitingKindOfChat, useSessionsStore } from "../agent/sessions-store";
import { designAgentDraftLabel, designAgentRevealTarget, useDesignAgentActivity, type DesignAgentRevealTarget } from "./design-agent-drafts";
import { observeDesignCanvasPaint } from "./design-canvas-camera";
import type { DesignCanvasRect } from "./design-canvas-math";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import {
  designAgentDraftsByFile, forgetDesignAgentChange, useDesignAgentChanged, useDesignAgentDraftStore, type DesignAgentDraftEntry,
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

function useChatTitle(chatId: string | null): string | null {
  return useWorkspaceStore((state) => (chatId && state.chats.find((chat) => chat.id === chatId)?.title?.trim()) || null);
}

type MarkProps = Omit<React.ComponentPropsWithoutRef<typeof Button>, "variant" | "type"> & { state: "working" | "waiting" | "changed"; label: string };

/** Plain words and a small sign behind a name, no box. */
const DesignAgentMark = React.forwardRef<HTMLButtonElement, MarkProps>(function DesignAgentMark({ state, label, children, className, ...props }, ref) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="accent"
      data-design-agent-mark={state}
      aria-label={label}
      className={cn("pointer-events-auto flex shrink-0 items-center gap-1 rounded-none border-0 p-0 text-2xxs leading-4 hover:bg-transparent",
        state === "waiting" ? "text-orange-text" : "text-fg3 hover:text-fg2", className)}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      {...props}
    >
      {state === "working" ? <RunStream size={11} /> : state === "waiting" ? "Waiting for you" : "Changed"}
      {children}
    </Button>
  );
});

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

  if (writing !== null) return (
    <Tooltip label={waiting ? "Answer in the chat" : title ?? "The agent works here"} side="top">
      <DesignAgentMark state={waiting ? "waiting" : "working"} label={waiting ? "The agent waits for you" : `${title ?? "The agent"} works here`}
        // On a narrow frame its own name goes before the chat's.
        className={cn("ml-1.5", !waiting && "min-w-3 shrink-[9999] justify-start overflow-hidden")} onClick={() => openAgentChat(chatId)}>
        {!waiting && writing.startsWith("+") && title ? <span className="max-w-32 truncate">{title}</span> : null}
      </DesignAgentMark>
    </Tooltip>
  );
  return changed ? (
    <Tooltip label="See the changes" side="top">
      <DesignAgentMark state="changed" label="Changed by the agent. See the changes" className="ml-1.5" disabled={!folder}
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
  const { frames, active } = input;
  const reveal = React.useCallback(({ files, rects, pageId }: DesignAgentRevealTarget) =>
    zoomActionsRef.current?.revealFrames?.({ files, rects, ...(pageId ? { pageId } : {}) }), [zoomActionsRef]);
  const { entries, context, placements } = useDesignAgentActivity({ ...input, onReveal: reveal });
  const working = useMemo(() => active ? entries.filter(({ savedAt }) => savedAt === null) : [], [active, entries]);
  const placeOf = useMemo(() => new Map(working.map(({ draft: { id, file } }) => [id,
    frames.find((frame) => frame.file === file && frame.kind !== "text") ?? context.ghosts.find(({ entry }) => entry.draft.id === id)?.rect])), [context, frames, working]);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const inView = useNamesInView(anchorRef, placeOf);
  const activeChatId = useActiveChatId();
  const waitingChat = useSessionsStore((state) =>
    active ? [...working.map(({ draft }) => draft.chatId ?? null), activeChatId].find((chatId) => isWaiting(chatId)(state)) ?? null : null);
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

/** Whose name line can be read right now. Answers again only when one comes
 * into view or leaves it, never while the canvas just moves. */
function useNamesInView(anchor: RefObject<HTMLElement>, places: ReadonlyMap<string, DesignCanvasRect | undefined>): readonly string[] {
  const [seen, setSeen] = useState(NONE);
  useEffect(() => {
    const world = anchor.current?.closest("[data-design-workspace-surface]")?.querySelector<HTMLDivElement>("[data-design-canvas-world]");
    if (!world || !places.size) {
      setSeen(NONE);
      return;
    }
    return observeDesignCanvasPaint(world, ({ zoom, panX, panY }, { width, height }) => {
      const next = [...places].flatMap(([id, place]) => {
        if (!place) return [];
        const left = place.x * zoom + panX, top = place.y * zoom + panY;
        return top > 0 && top < height && left < width && left + place.width * zoom > 0 ? [id] : [];
      });
      setSeen((current) => current.join() === next.join() ? current : next);
    });
  }, [anchor, places]);
  return seen;
}
