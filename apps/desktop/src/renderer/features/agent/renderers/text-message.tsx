import { sayInCorner } from "../next/around/corner";
import { moderationNotice } from "@zeros/protocol/codex-chat";
import { nextNotice, NoticeWords } from "../next/around/notice-line";
import { helpline } from "../next/around/notice-words";
import { AgentNotice } from "../agent-notice";
import type { MessageDesignFrame } from "@zeros/protocol/agent-messages";
import { DesignFramePill, validMessageDesignFrame } from "../design-frame-pill";
// ──────────────────────────────────────────────────────────
// TextMessage — user / agent / system bubbles (AI Elements)
// ──────────────────────────────────────────────────────────
//
// Agent replies render as sanitized markdown
// (marked + DOMPurify, see ../markdown.ts). The
// the per-message useMemo + the MessageView memo together
// guarantee finalized messages parse exactly once and only
// the actively-streaming message re-parses on each chunk.
// Cost stays flat regardless of transcript length.
//
// User and system messages stay plain-text. Users rarely
// type markdown, and rendering their input as HTML would
// surprise them.
//
// thought messages route through EventRowRenderer — they don't reach
// this renderer in the default registry.
//
// Bubble chrome uses
// .zeros-agent-msg* CSS classes to AI Elements <Message> +
// <MessageContent>. The role mapping is:
//   - Zeros `agent`  → AI Elements `assistant`
//   - Zeros `user`   → `user`
//   - Zeros `system` → `system`
// Attachment chips + resume/summary boundary dividers keep
// their existing markup so app-shell.css selectors continue
// to bind.
// ──────────────────────────────────────────────────────────

import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { AlarmClock, ChevronDown, ChevronUp, CornerDownRight, Play, RotateCcw } from "lucide-react";
import type { Renderer, RendererContext } from "./types";
import type {
  AgentTextMessage,
  AgentTextMessageAttachment,
  MessageContentSegment,
} from "../use-agent-session";
import { createStreamingMarkdownRenderer, drawFormulas, renderMarkdownSegments, fileRefLocation, fileRefPath } from "../markdown";
import { lazyModule, useLazyModule } from "@/renderer/shared/lib/lazy-module";
import type { FileRefLocation } from "../markdown-file-path";
import { iconForFile } from "../agent-attachments";
// Direct path (not the barrel) so the message renderer doesn't pull in the
// whole TipTap editor — just the static pill views.
import {
  MentionPillView,
  AttachmentPillView,
  SkillPillView,
} from "../composer-editor/pill-views";
import { SLASH_COMMAND_ACCENT, sentCommandRuns } from "../composer-editor/slash-command-match";
import type { AvailableCommand } from "../../../platform/bridge/agent-events";
import {
  Message,
  MessageContent,
} from "@/renderer/shared/ui/primitives/elements";
import { Badge, Tooltip } from "@/renderer/shared/ui/primitives";
import { trimTrailingSegments } from "./trim-trailing-segments";
import { groupMessageSegments, type GroupedMessageSegment } from "../composer-editor/attachment-group";
import { openFileGroup } from "@/renderer/shell/workbench/file-group-navigation";
import { openFilePill, warmFilePill } from "@/renderer/shell/workbench/file-pill-navigation";
import { useAttachmentPillFile } from "../attachment-pill-file";
import { Button } from "@/renderer/shared/ui/primitives";
import { FileTypeIcon } from "../composer-editor/file-type-icon";
import { COMPOSER_PILL_SPACING, PILL_HOVER, PILL_SHELL } from "../composer-editor/pill-views";
import { cn } from "@/renderer/shared/ui/cn";
import { MarkdownCodeBlock } from "./markdown-code-block";
import { useAttachmentImageSource } from "../attachment-image-source";
import { SENT_IMAGE_THUMBNAILS, sentMessageImages, type ImagePreviewItem } from "../image-preview-gallery";
import { tailClosed } from "./text-reveal";
import { KeepSelection } from "./keep-selection";
import { usePressHold } from "./use-press-hold";
import { RevealHeldContext, useTextReveal } from "./use-text-reveal";
import { fallbackDisplayText } from "../model-fallback";
import { wakeupDisplayText } from "../wakeup-notice";
import type { RemoteHostNotice, RemoteWentBack } from "../../../platform/bridge/remote-transcripts";
import { isShellBlock } from "../../command-runs/command-block";
import { LocalLinkHtml, LocalLinkText } from "../local-links/text";
import { LocalNoteRow } from "../local-links/note-row";
import { formulaSourceCopy, parseReply, previewText } from "../chat-selection";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { MessageHoverActions } from "../message-hover-actions";
import { canOpenPathLocally, getLocalHomeDirectory, revealInFinder, shellOpenUrl } from "@/renderer/platform/app";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { chatMarkdownPathTarget } from "../chat-markdown-path";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { isContextMenuKey, useChatFileLinkMenu } from "../chat-file-link-menu";
import { ImageHoverCard, imagePreviewMimeType } from "../image-hover-card";
import { isVideoFile } from "../composer-editor/video-key-frames";
import { useVideoPoster } from "../video-poster";

type ChatRole = "user" | "assistant" | "system";

function mapRole(role: AgentTextMessage["role"]): ChatRole {
  if (role === "agent") return "assistant";
  if (role === "user") return "user";
  return "system";
}

/** Resolve a file path from a click/keydown inside the output markdown: a
 *  linkified inline-code chip (`data-file-path`) or an anchor whose href is a
 *  workspace-relative file path. Returns null for anything else (external
 *  links, plain prose) so the default behaviour is left untouched. */
function filePathFromMarkdownTarget(target: EventTarget | null): string | null {
  return fileRefFromMarkdownTarget(target)?.path ?? null;
}

function fileRefFromMarkdownTarget(target: EventTarget | null): { path: string; location?: FileRefLocation; element: HTMLElement } | null {
  if (!(target instanceof HTMLElement)) return null;
  const chip = target.closest<HTMLElement>("[data-file-path]");
  if (chip) {
    const path = chip.getAttribute("data-file-path");
    if (!path) return null;
    const line = Number(chip.getAttribute("data-file-line"));
    const column = Number(chip.getAttribute("data-file-column"));
    if (!Number.isSafeInteger(line) || line < 1) return { path, element: chip };
    return { path, element: chip, location: Number.isSafeInteger(column) && column > 0 ? { line, column } : { line } };
  }
  const anchor = target.closest("a");
  const href = anchor?.getAttribute("href") ?? "";
  const path = anchor ? fileRefPath(href, true, { allowHome: true }) : null;
  return anchor && path ? { path, element: anchor, location: fileRefLocation(href) } : null;
}

function warmMarkdownTarget(event: SyntheticEvent, ctx: RendererContext): void {
  if (ctx.attachmentImagesActive === false) return;
  const path = filePathFromMarkdownTarget(event.target);
  if (!path) return;
  if (path.startsWith("~/") && canOpenPathLocally(ctx.attachmentCwd)) {
    void getLocalHomeDirectory().catch(() => {});
    return;
  }
  const target = chatMarkdownPathTarget(path, ctx.attachmentCwd, false);
  if (target) ctx.warmFile?.(target.path);
}

/** Open a file in workbench when the user activates a file reference in the
 *  agent's markdown, and route the ACTIVE workspace's PR link to the workbench
 *  PR tab; otherwise let the event proceed (text selection, other external
 *  links, in-page anchors). */
export async function handleMarkdownActivate(e: SyntheticEvent, ctx: RendererContext): Promise<void> {
  const reference = fileRefFromMarkdownTarget(e.target);
  if (reference) {
    const { path, location } = reference;
    e.preventDefault();
    if (ctx.attachmentImagesActive === false) return;
    const local = canOpenPathLocally(ctx.attachmentCwd);
    const element = e.target;
    let home: string | undefined;
    if (local && path.startsWith("~/")) {
      home = await getLocalHomeDirectory().catch(() => undefined);
      if (element instanceof Element && (!element.isConnected || element.closest("[inert]"))) return;
    }
    const target = chatMarkdownPathTarget(path, ctx.attachmentCwd, local, home);
    if (target?.kind === "workspace") {
      if (location) ctx.openFile?.(target.path, location);
      else ctx.openFile?.(target.path);
    }
    if (target?.kind === "finder") {
      await revealInFinder(target.path).catch(() => sayInCorner({ red: true, title: "Finder didn’t open" }, () => toast.error("Couldn’t show this path in Finder.")));
    }
    return;
  }
  // A link to THIS workspace's PR ("PR created: https://github.com/…/pull/13")
  // focuses the Review tab instead of leaving the app.
  const anchor = e.target instanceof HTMLElement ? e.target.closest("a") : null;
  const href = anchor?.getAttribute("href") ?? "";
  if (href && ctx.attachmentImagesActive !== false && (ctx.openPreviewUrl?.(href) || ctx.openPrUrl?.(href))) {
    e.preventDefault();
    return;
  }
  // A bare remote image opens in the person's browser through the validated shell command.
  const image = !anchor && e.target instanceof HTMLImageElement
    ? normalizeExternalHttpUrl(e.target.getAttribute("src") ?? "") : null;
  if (image && ctx.attachmentImagesActive !== false) {
    e.preventDefault();
    if (!ctx.openPreviewUrl?.(image)) void shellOpenUrl(image).catch(() => {});
  }
}

/** A quick press inside selected text starts a native text drag on macOS too.
 * Only arm the pressed element for this gesture so ordinary selection still works. */
function armSelectedTextDrag(event: React.PointerEvent<HTMLDivElement>): void {
  // A formula's letters and signs are MathML: the formula around them drags.
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-formula]") ?? event.target : null;
  if (event.button !== 0 || event.pointerType !== "mouse" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey ||
    !(target instanceof HTMLElement) || target.closest('a,button,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[draggable]')) return;
  const doc = target.ownerDocument;
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  if (!event.currentTarget.contains(range.commonAncestorContainer) ||
      !Array.from(range.getClientRects()).some(rect => event.clientX >= rect.left && event.clientX < rect.right &&
        event.clientY >= rect.top && event.clientY < rect.bottom)) return;
  const text = formulaSourceCopy(range)?.text ?? selection.toString();
  const view = doc.defaultView;
  if (!text || !view) return;
  const gesture = new AbortController();
  const options = { signal: gesture.signal };
  const finish = () => {
    gesture.abort();
    target.removeAttribute("draggable");
  };
  target.draggable = true;
  target.addEventListener("dragstart", drag => {
    if (!drag.dataTransfer) return;
    drag.dataTransfer.clearData();
    drag.dataTransfer.setData("text/plain", text);
    drag.dataTransfer.effectAllowed = "copy";
  }, options);
  view.addEventListener("pointerup", finish, { ...options, capture: true });
  view.addEventListener("pointercancel", finish, { ...options, capture: true });
  view.addEventListener("dragend", finish, { ...options, capture: true });
  view.addEventListener("blur", finish, options);
}

const formulaDrawing = lazyModule(() => import("../formula-drawing"));

type DisplaySegment = GroupedMessageSegment | { type: "design-frames"; items: MessageDesignFrame[] };

function groupDesignFrames(segments: readonly GroupedMessageSegment[]): DisplaySegment[] {
  const result: DisplaySegment[] = [];
  for (const segment of segments) {
    const item = segment.type === "attachment" && segment.designFrame;
    if (!validMessageDesignFrame(item)) { result.push(segment); continue; }
    const previous = result.at(-1);
    const owner = previous?.type === "design-frames" && previous.items[0];
    if (previous?.type === "design-frames" && owner && owner.workspaceId === item.workspaceId &&
        owner.directoryId === item.directoryId && owner.pageId === item.pageId) previous.items.push(item);
    else result.push({ type: "design-frames", items: [item] });
  }
  return result;
}

export const TextMessage: Renderer<AgentTextMessage> = memo(
  function TextMessage({ message, ctx }) {
    // Hooks must be declared above any conditional return — otherwise a
    // message flipping between resumeBoundary and a normal text message
    // changes the hook count and React throws "Rendered more hooks than
    // during the previous render", blanking the chat surface.
    const role = mapRole(message.role);
    const onOpenPreview = ctx.attachmentImagesActive === false ? undefined : ctx.openPreviewUrl;
    const useMarkdown = message.role === "agent" && !message.modelFallback && !message.wakeupNotice;
    // The live tail message renders everything received and is revealed unit
    // by unit (render first, then reveal); an in-between one appears whole.
    const live = useMarkdown && ctx.isStreaming && ctx.lastMessageId === message.id;
    const press = usePressHold(message.modelFallback ? fallbackDisplayText(message.modelFallback) : message.text,
      live && ctx.attachmentImagesActive !== false);
    const text = press.shown;
    const proseRef = useRef<HTMLDivElement>(null);
    const fileMenu = useChatFileLinkMenu(ctx.attachmentCwd, ctx.attachmentImagesActive !== false);
    const reportHeld = useContext(RevealHeldContext);
    const liveLocal = !!ctx.liveTextSource && live && ctx.attachmentImagesActive !== false;
    // Chat keeps the answer's single line breaks.
    const parse = useMemo(() => liveLocal ? createStreamingMarkdownRenderer({ breaks: true, formulas: true })
      : (value: string) => renderMarkdownSegments(value, { breaks: true, formulas: true, live }), [liveLocal, live]);
    const parsed = useMemo(
      () => (useMarkdown ? parse(text) : null),
      [useMarkdown, text, parse],
    );
    const drawing = useLazyModule(formulaDrawing, !!parsed?.some((segment) => segment.type === "html" && segment.formulas));
    const segments = useMemo(() => parsed && drawing ? drawFormulas(parsed, drawing.drawFormula) : parsed, [parsed, drawing]);
    const { chatId, attachmentCwd, attachmentImagesActive, runsCommands } = ctx;
    const runs = useMemo(() => useMarkdown && runsCommands && chatId && attachmentCwd
      ? { source: chatId, part: message.id, folder: attachmentCwd, at: message.createdAt, active: attachmentImagesActive !== false } : undefined,
    [useMarkdown, runsCommands, chatId, attachmentCwd, attachmentImagesActive, message.id, message.createdAt]);
    const showsCommands = !!runs && !!segments?.some((segment) => segment.type === "code" && isShellBlock(segment.lang));
    useTextReveal(proseRef, { source: text, live, turnLive: ctx.isStreaming,
      endedNaturally: !ctx.isStreaming && ctx.turnEndedNaturally === true,
      active: ctx.attachmentImagesActive !== false, createdAt: message.createdAt, phase: message.phase,
      paused: press.holding,
      onHeld: reportHeld ? (held: boolean | null) => reportHeld(message.id, held) : undefined });

    // Drop trailing whitespace from the sent user bubble so a message ending in
    // stray newlines/spaces doesn't render as a tall, mostly-empty bubble (the
    // composer keeps `whitespace-pre-wrap`, which would otherwise preserve them).
    // Only the END is trimmed — interior + leading whitespace is kept verbatim.
    const displaySegments = useMemo(
      () =>
        message.segments ? groupDesignFrames(groupMessageSegments(trimTrailingSegments(message.segments))) : undefined,
      [message.segments],
    );
    const sentImages = useMemo(() => message.role !== "user" ? [] : sentMessageImages(
      message.segments?.length
        ? message.segments.filter((segment): segment is Extract<MessageContentSegment, { type: "attachment" }> => segment.type === "attachment")
        : message.attachments,
      ctx.attachmentCwd,
    ), [message.role, message.segments, message.attachments, ctx.attachmentCwd]);
    // A reply to selected transcript text: a Markdown quote, a blank line, then
    // the reply, with no pills in between.
    const reply = useMemo(() => {
      if (message.role !== "user") return null;
      if (!displaySegments || displaySegments.length === 0) return parseReply(text);
      const only = displaySegments.length === 1 ? displaySegments[0] : null;
      return only?.type === "text" ? parseReply(only.text) : null;
    }, [message.role, displaySegments, text]);

    // Session-continuity notices (resumeBoundary) never render — session
    // rebuilds are invisible by design, with no resume or continuation UI.
    // groupMessagesIntoTurns drops them before they reach
    // this renderer; this guard covers any other dispatch path.
    if (message.resumeBoundary || message.retracted) return null;
    const notice = nextNotice(message, ctx);
    if (notice !== undefined) return notice;
    if (message.moderation && message.moderation.mode !== "show") return <AgentNotice message={moderationNotice(message.moderation)} />;
    if (message.role === "system" && (message as RemoteHostNotice).hostNotice)
      return <AgentNotice tone="neutral" data-find-row={message.id} message={message.text} />;
    if (message.localNote) return <LocalNoteRow note={message.localNote} />;
    const Sign = message.wakeupNotice ? AlarmClock : (message as RemoteWentBack).wentBack ? RotateCcw : null;
    if (Sign) return (
      <div data-find-row={message.id} data-wakeup-notice={message.wakeupNotice ? "" : undefined} role={ctx.isStreaming ? "status" : undefined} className="text-fg3 flex items-start gap-2 py-1 text-reading leading-5">
        <Sign aria-hidden="true" className="text-fg2 mt-0.5 size-4 shrink-0" />
        <span>{message.wakeupNotice ? wakeupDisplayText(message.wakeupNotice) : message.text}</span>
      </div>
    );

    return (
      <AgentMessageHover message={message} ctx={ctx} wrap={useMarkdown} enabled={!ctx.isStreaming && !!text.trim()}>
        <Message from={role}>
          {/* The assistant joins the user in variant="flat" — agent
            output is free-flow body copy, no card chrome. System keeps
            "default" for its muted-bubble divider treatment. The user
            bubble's chrome lives on TurnPromptHeader; the assistant's
            text now reads as direct page content rather than a
            chat bubble. */}
          <MessageContent
            data-find-row={message.id}
            onPointerDownCapture={armSelectedTextDrag}
            variant={role === "system" ? "default" : "flat"}
            // Auto-sent bubbles (PR island / Create PR) read as --accent-on-bg on
            // the blue bubble TurnPromptHeader paints (cn/twMerge lets this
            // override the flat variant's text-fg1).
            // A formula on its own line is centered in the lane, however
            // narrow the text around it is. A command that can run has the
            // whole lane for what it prints, from before the click.
            className={
              message.role === "user" && message.autoAction
                ? "text-accent-on-bg"
                : cn("has-[.zeros-md-formula-display]:w-full", showsCommands && "w-full")
            }
          >
            {sentImages.length > 0 && (
              <SentImageThumbnails
                images={sentImages}
                active={ctx.attachmentImagesActive !== false}
                onPreview={ctx.previewImages}
              />
            )}
            {reply && !message.attachments?.length ? (
              <ReplyMessageText quote={reply.quote} reply={reply.reply} active={ctx.attachmentImagesActive !== false} onOpenPreview={onOpenPreview} />
            ) : message.role === "user" &&
            displaySegments &&
            displaySegments.length > 0 ? (
              // 2026-06-08 — inline render: text + mention/attachment pills
              // exactly where they were composed (no separate chip row).
              // wrap-anywhere (not break-words): `anywhere` also counts its
              // break opportunities in min-content sizing, so a pasted log or
              // JSON blob never makes the message's min-content wider than the
              // lane, and the text wraps at the bubble's edge.
              <div className="text-reading wrap-anywhere whitespace-pre-wrap">
                {displaySegments.map((seg, i) => (
                  <MessageSegmentView
                    key={i}
                    seg={seg}
                    onPreviewImage={ctx.previewImage}
                    onOpenPreview={onOpenPreview}
                    attachmentCwd={ctx.attachmentCwd}
                    attachmentImagesActive={ctx.attachmentImagesActive}
                    commands={message.autoAction ? undefined : ctx.slashCommands}
                  />
                ))}
              </div>
            ) : (
              <>
                {message.role === "user" &&
                  message.attachments &&
                  message.attachments.length > 0 && (
                    // Pre-editor messages (no segments): attachment chips above
                    // the bubble, same pill shape as the composer's old strip.
                    <div
                      className="mb-1.5 flex flex-nowrap gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:shrink-0"
                      role="list"
                    >
                      {groupDesignFrames(message.attachments.map(a => ({ ...a, type: "attachment" }))).map((a, i) => a.type === "design-frames" ? (
                        <DesignFramePill key={i} items={a.items} cwd={ctx.attachmentImagesActive === false ? null : ctx.attachmentCwd} />
                      ) : a.type === "attachment" && (
                        <UserBubbleAttachment
                          key={i}
                          a={a}
                          onPreviewImage={ctx.previewImage}
                          attachmentCwd={ctx.attachmentCwd}
                          attachmentImagesActive={ctx.attachmentImagesActive}
                        />
                      ))}
                    </div>
                  )}
                {useMarkdown && segments != null ? (
                  // Agent output: prose runs render as sanitised HTML; top-level
                  // code fences mount as <MarkdownCodeBlock> (shiki + copy). The
                  // container delegates clicks/Enter on file-path chips + links
                  // to workbench (see handleMarkdownActivate).
                  <div
                    ref={proseRef}
                    className="zeros-agent-md"
                    data-opens-images=""
                    onPointerDownCapture={press.onPointerDownCapture}
                    onPointerOver={(event) => warmMarkdownTarget(event, ctx)}
                    onFocus={(event) => warmMarkdownTarget(event, ctx)}
                    onClick={(e) => handleMarkdownActivate(e, ctx)}
                    onContextMenu={(e) => {
                      const reference = fileRefFromMarkdownTarget(e.target);
                      if (reference) fileMenu.open(e, reference.path, reference.element);
                    }}
                    onKeyDown={(e) => {
                      if (isContextMenuKey(e)) {
                        const reference = fileRefFromMarkdownTarget(e.target);
                        if (reference) fileMenu.open(e, reference.path, reference.element);
                        return;
                      }
                      if (e.key !== "Enter" && e.key !== " ") return;
                      handleMarkdownActivate(e, ctx);
                    }}
                  >
                    <KeepSelection within={proseRef} live={live}>
                      {segments.map((seg, i) =>
                        seg.type === "code" ? (
                          <MarkdownCodeBlock
                            key={i}
                            code={seg.code}
                            lang={seg.lang}
                            writing={live && i === segments.length - 1 && !tailClosed(text)}
                            open={seg.open}
                            index={segments.slice(0, i).filter(({ type }) => type === "code").length}
                            runs={runs}
                          />
                        ) : (
                          <LocalLinkHtml
                            key={i}
                            className="zeros-md-prose"
                            html={seg.html}
                            workspaceCwd={ctx.attachmentCwd ?? null}
                            workspaceActive={ctx.attachmentImagesActive !== false}
                            openImages
                            live={live}
                            writing={live && i === segments.length - 1 && !tailClosed(text)}
                          />
                        ),
                      )}
                    </KeepSelection>
                  </div>
                ) : (
                  // Plain text (user / system). The reading size and
                  // `whitespace-pre-wrap` match the composer exactly; a system
                  // notice keeps its 13px on 20px lines. User bubbles trim
                  // trailing whitespace so stray end-of-message newlines/spaces
                  // don't balloon the bubble; interior/leading spacing is kept.
                  // wrap-anywhere: see the segments branch above.
                  reply ? <ReplyMessageText quote={reply.quote} reply={reply.reply} active={ctx.attachmentImagesActive !== false} onOpenPreview={onOpenPreview} /> : (
                    <div className={cn(message.role === "system" ? "leading-5" : "text-reading", "wrap-anywhere whitespace-pre-wrap")}>
                      {message.role === "user"
                        ? <SentText text={text.trimEnd()} commands={message.autoAction ? undefined : ctx.slashCommands} onOpenPreview={onOpenPreview} />
                        : <LocalLinkText text={text} webLinks={false} onOpenPreview={onOpenPreview} />}
                    </div>
                  )
                )}
              </>
            )}
          </MessageContent>
        </Message>
        {fileMenu.menu}
        {/* No "Summary" divider: summaryBoundary still cuts the replay preamble
          (replay.ts), but compaction points get no visible boundary UI in the
          timeline. */}
        {message.moderation?.mode === "show" && message.moderation.annotation &&
          (ctx.notices ? <NoticeWords words={helpline(message.moderation)!} /> : <AgentNotice message={moderationNotice(message.moderation)} />)}
      </AgentMessageHover>
    );
  },
);

/** Whether a one-line truncating element cuts its text at its current width.
 *  Observed only while `watch` (collapsed and shown); a narrow split pane
 *  clips short text too. */
function useClipped<T extends HTMLElement>(watch: boolean) {
  const [element, ref] = useState<T | null>(null);
  const [value, setValue] = useState(false);
  useLayoutEffect(() => {
    if (!element || !watch) return;
    const measure = () => setValue(element.scrollWidth > element.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, watch]);
  return { ref, value };
}

/** A sent reply: the quoted text on one muted line, then ↳ and the reply.
 *  A quote that doesn't fit expands in place, so none of it is lost. */
function ReplyMessageText({ quote, reply, active, onOpenPreview }: {
  quote: string; reply: string; active: boolean; onOpenPreview?: RendererContext["openPreviewUrl"];
}) {
  const [expanded, setExpanded] = useState(false);
  const line = previewText(quote);
  // Retained hidden chats measure nothing; the last answer stands until shown.
  const clipped = useClipped<HTMLSpanElement>(!expanded && active);
  const folds = line !== quote || clipped.value || expanded;
  return (
    <div data-reply-message="" className="flex min-w-0 flex-col gap-0.5">
      <div className="flex min-w-0 items-start gap-1">
        <blockquote
          data-reply-quote=""
          data-expanded={expanded || undefined}
          className={cn("text-fg3 min-w-0 flex-1 text-sm", expanded ? "whitespace-pre-wrap wrap-anywhere" : "flex")}
        >
          {expanded ? `“${quote}”` : (
            <>
              <span aria-hidden="true">“</span>
              <span ref={clipped.ref} className="min-w-0 truncate">{line}</span>
              <span aria-hidden="true">”</span>
            </>
          )}
        </blockquote>
        {folds && (
          <IconButton
            size="inline"
            label={expanded ? "Show less of the quote" : "Show the whole quote"}
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? <ChevronUp /> : <ChevronDown />}
          </IconButton>
        )}
      </div>
      <div className="flex min-w-0 items-start gap-1.5">
        <CornerDownRight aria-hidden="true" className="text-fg3 mt-1 size-3.5 shrink-0" />
        <div className="text-reading min-w-0 wrap-anywhere whitespace-pre-wrap">
          <LocalLinkText text={reply} webLinks onOpenPreview={onOpenPreview} />
        </div>
      </div>
    </div>
  );
}

/** Each thumbnail keeps its image's shape at 64px tall, between 40 and 128px
 *  wide; in a narrow bubble they shrink, cropped, so the row stays one row. */
const SENT_IMAGE_THUMB = "relative h-16 max-w-32 min-w-10 shrink overflow-hidden rounded-lg p-0";

/** A sent message's images as one row of thumbnails above its text; its
 *  pills stay as they are. Past four, the last thumbnail shows "+N". A click
 *  opens the full-screen preview there, with ← → through every image of the
 *  message. An image that cannot be read gets no thumbnail and no stop. */
function SentImageThumbnails({ images, active, onPreview }: {
  images: readonly ImagePreviewItem[];
  active: boolean;
  onPreview?: RendererContext["previewImages"];
}) {
  const leading = images.slice(0, SENT_IMAGE_THUMBNAILS);
  const [sources, setSources] = useState<ReadonlyMap<ImagePreviewItem, string | null>>(new Map());
  const report = useCallback((item: ImagePreviewItem, source: string | null) => setSources(current => {
    if (current.get(item) === source) return current;
    const next = new Map(current);
    next.set(item, source);
    return next;
  }), []);
  // Images past the thumbnails are read only when the preview reaches them.
  const gallery = images.filter((item, index) => index >= SENT_IMAGE_THUMBNAILS || sources.get(item));
  const shown = leading.filter(item => sources.get(item));
  const more = gallery.length - shown.length;
  return (
    <>
      {leading.map((item, index) => (
        <SentImageSource key={index} item={item} active={active} onSource={report} />
      ))}
      {shown.length > 0 && (
        <div data-sent-images="" className="flex max-w-full min-w-0 gap-1 overflow-hidden">
          {shown.map((item, index) => {
            const last = index === shown.length - 1 && more > 0;
            const content = (
              <>
                <img src={sources.get(item)!} alt="" decoding="async" className="h-full w-full object-cover" />
                {last && <Badge className="absolute right-1 bottom-1">+{more}</Badge>}
              </>
            );
            if (!onPreview) return <span key={index} className={cn(SENT_IMAGE_THUMB, "inline-flex")}>{content}</span>;
            return (
              <Tooltip key={index} label={item.name}>
                <Button
                  variant="ghost"
                  aria-label={last ? `Preview ${item.name} and ${more} more` : `Preview ${item.name}`}
                  className={SENT_IMAGE_THUMB}
                  onClick={event => {
                    event.stopPropagation();
                    onPreview(gallery, gallery.indexOf(item));
                  }}
                >
                  {content}
                </Button>
              </Tooltip>
            );
          })}
        </div>
      )}
    </>
  );
}

function SentImageSource({ item, active, onSource }: {
  item: ImagePreviewItem;
  active: boolean;
  onSource: (item: ImagePreviewItem, source: string | null) => void;
}) {
  const source = useAttachmentImageSource({
    cwd: item.cwd,
    diskPath: item.diskPath,
    attachmentId: item.attachmentId,
    legacyUri: item.src,
    enabled: active,
  });
  useEffect(() => onSource(item, source), [item, source, onSource]);
  return null;
}

/** Single chip on a user bubble showing an attached file. Same
 *  pill shape as the composer's chips so the UI reads as one
 *  system across staging (composer chip strip) and history
 *  (user-bubble chip strip). Image chips show a small thumbnail
 *  + filename and open the saved file in a new tab on click;
 *  file chips show the matching format icon (FileText /
 *  FileJson / Code2 / etc.) + filename. */
/** Shared pill geometry for the message-bubble chips. Same look as the
 *  composer's attachment chips so staging and history match. Image
 *  variant gets `cursor-pointer`; file variant is inert. */
const MSG_CHIP_BASE = cn(PILL_SHELL, COMPOSER_PILL_SPACING, "no-underline");
const MSG_CHIP_THUMB = "size-4 shrink-0 rounded-sm object-cover";
const MSG_CHIP_ICON =
  "inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-fg2";
const MSG_CHIP_LABEL = "overflow-hidden text-ellipsis whitespace-nowrap";

/** A sent prompt's text with its commands tinted and skills as chips, as the
 *  composer showed them. The text itself is what was sent. */
function SentText({ text, commands, onOpenPreview }: {
  text: string;
  commands?: readonly AvailableCommand[];
  onOpenPreview?: RendererContext["openPreviewUrl"];
}) {
  const runs = useMemo(() => commands?.length ? sentCommandRuns(text, commands) : null, [text, commands]);
  if (!runs) return <LocalLinkText text={text} webLinks onOpenPreview={onOpenPreview} />;
  return runs.map((run, index) => run.type === "skill" ? <SkillPillView key={index} name={run.name} />
    : run.type === "command" ? <span key={index} data-slash-command="" className={SLASH_COMMAND_ACCENT}>{run.text}</span>
    : <LocalLinkText key={index} text={run.text} webLinks onOpenPreview={onOpenPreview} />);
}

/** One inline piece of a sent user message — plain text, a mention pill, or
 *  an attachment pill — rendered with the same components the composer uses. */
function MessageSegmentView({
  seg,
  onPreviewImage,
  onOpenPreview,
  attachmentCwd,
  attachmentImagesActive,
  commands,
}: {
  seg: DisplaySegment;
  onPreviewImage?: (src: string) => void;
  onOpenPreview?: RendererContext["openPreviewUrl"];
  attachmentCwd?: string | null;
  attachmentImagesActive?: boolean;
  commands?: readonly AvailableCommand[];
}) {
  if (seg.type === "text") return <SentText text={seg.text} commands={commands} onOpenPreview={onOpenPreview} />;
  if (seg.type === "design-frames") return <DesignFramePill items={seg.items} cwd={attachmentImagesActive === false ? null : attachmentCwd} />;
  if (seg.type === "attachment-group") {
    const available = !!attachmentCwd && attachmentImagesActive !== false && seg.files.every(file => !!file.diskPath);
    return <Tooltip label={`${seg.name} · ${seg.files.length} files`}><Button variant="ghost" data-attachment-pill="" data-attachment-group=""
      className={cn(PILL_SHELL, PILL_HOVER, COMPOSER_PILL_SPACING)} disabled={!available} aria-label={`Open ${seg.name}, ${seg.files.length} files`}
      onClick={event => { event.stopPropagation(); if (available) openFileGroup(attachmentCwd, {
        id: seg.id, name: seg.name, files: seg.files.map(file => ({ name: file.name, path: file.diskPath!, attachmentId: file.attachmentId })),
      }); }}>
      <FileTypeIcon name={seg.files[0].name} kind="file" size={13} />
      <span className="max-w-[16rem] truncate">{seg.name}</span>
      <span className="text-fg3 text-2xxs">+{seg.files.length - 1}</span>
    </Button></Tooltip>;
  }
  if (seg.type === "mention") {
    return (
      <MentionPillView label={seg.label} path={seg.path} kind={seg.kind} />
    );
  }
  return (
    <MessageAttachmentPill
      seg={seg}
      cwd={attachmentCwd}
      active={attachmentImagesActive}
      onPreview={onPreviewImage}
    />
  );
}

function MessageAttachmentPill({
  seg,
  cwd,
  active,
  onPreview,
}: {
  seg: Extract<MessageContentSegment, { type: "attachment" }>;
  cwd?: string | null;
  active?: boolean;
  onPreview?: (src: string) => void;
}) {
  const saved = useAttachmentPillFile({ cwd, diskPath: seg.diskPath, attachmentId: seg.attachmentId, enabled: active !== false });
  const source = useAttachmentImageSource({
    cwd,
    diskPath: seg.diskPath,
    attachmentId: seg.attachmentId,
    legacyUri: seg.thumbnailUri,
    enabled: active !== false && seg.kind === "image",
  });
  const video = seg.kind !== "image" && isVideoFile({ name: seg.name, mimeType: seg.mimeType ?? "" });
  const poster = useVideoPoster({ cwd, path: saved.path, enabled: active !== false && video && !saved.resolving });
  if (saved.path && cwd) {
    const pill = <Button variant="ghost" data-attachment-pill=""
      disabled={active === false || saved.resolving} aria-label={`Open ${seg.name}`} className={cn(PILL_SHELL, PILL_HOVER, COMPOSER_PILL_SPACING)}
      onPointerEnter={() => warmFilePill(cwd, saved.path!)} onFocus={() => warmFilePill(cwd, saved.path!)}
      onClick={event => { event.stopPropagation(); openFilePill(cwd, saved.path!); }}>
      {seg.kind === "image" && source ? <img src={source} alt="" loading="lazy" decoding="async" className="size-4 shrink-0 rounded-sm object-cover" />
        : poster ? <VideoPoster source={poster} />
        : <FileTypeIcon name={seg.name} kind="file" size={13} />}<span className="max-w-[16rem] truncate">{seg.name}</span>
    </Button>;
    const imageMime = seg.kind === "image" ? imagePreviewMimeType(seg.name, seg.mimeType) : null;
    // The composer's hover card, reading the saved file as the composer does.
    if (imageMime) return <ImageHoverCard name={seg.name} mimeType={imageMime} cwd={cwd} path={saved.path}
      enabled={active !== false && !saved.resolving}>{pill}</ImageHoverCard>;
    return <Tooltip label={seg.name}>{pill}</Tooltip>;
  }
  return (
    <AttachmentPillView
      name={seg.name}
      kind={seg.kind}
      thumbnailUri={source ?? undefined}
      onPreview={onPreview}
    />
  );
}

/** A video's first frame at the pill's 16px, with a small play mark. */
function VideoPoster({ source }: { source: string }) {
  return (
    <span data-video-poster="" className="relative inline-flex size-4 shrink-0 overflow-hidden rounded-sm">
      <img src={source} alt="" decoding="async" className="size-full object-cover" />
      <span aria-hidden="true" className="bg-scrim absolute inset-0 flex items-center justify-center">
        <Play className="fill-accent-fg text-accent-fg size-2" strokeWidth={0} />
      </span>
    </span>
  );
}

function UserBubbleAttachment({
  a,
  onPreviewImage,
  attachmentCwd,
  attachmentImagesActive,
}: {
  a: AgentTextMessageAttachment;
  onPreviewImage?: (src: string) => void;
  attachmentCwd?: string | null;
  attachmentImagesActive?: boolean;
}) {
  const source = useAttachmentImageSource({
    cwd: attachmentCwd,
    diskPath: a.diskPath,
    attachmentId: a.attachmentId,
    legacyUri: a.thumbnailUri,
    enabled: attachmentImagesActive !== false && a.kind === "image",
  });
  const isImage = a.kind === "image" && Boolean(source);
  if (isImage && source) {
    return (
      <Tooltip label={a.name}>
        <button
          type="button"
          // stopPropagation so clicking an image opens the preview
          // WITHOUT triggering the surrounding TurnPromptHeader's
          // click-to-edit. User can still click text in the bubble to
          // enter edit mode; just images are exempted as a preview
          // affordance.
          onClick={(e) => {
            e.stopPropagation();
            if (onPreviewImage) {
              onPreviewImage(source);
            }
          }}
          className={cn(MSG_CHIP_BASE, PILL_HOVER, "cursor-pointer")}
        >
          <img
            src={source}
            alt=""
            loading="lazy"
            decoding="async"
            className={MSG_CHIP_THUMB}
          />
          <span className={MSG_CHIP_LABEL}>{a.name}</span>
        </button>
      </Tooltip>
    );
  }
  const Icon = iconForFile(a.name, a.mimeType);
  return (
    <Tooltip label={a.name}>
      <span className={`${MSG_CHIP_BASE} cursor-default`}>
        <span className={MSG_CHIP_ICON} aria-hidden="true">
          <Icon size={11} />
        </span>
        <span className={MSG_CHIP_LABEL}>{a.name}</span>
      </span>
    </Tooltip>
  );
}

/** Agent output and in-between messages get the floating popup: received
 *  time, copy and, in an interactive transcript, Side chat from here. */
function AgentMessageHover({ message, ctx, wrap, enabled, children }: {
  message: AgentTextMessage;
  ctx: RendererContext;
  wrap: boolean;
  enabled: boolean;
  children: ReactNode;
}) {
  if (!wrap) return <>{children}</>;
  const from = { messageId: message.messageId ?? message.id, promptId: ctx.turnPromptId ?? null, role: "agent" as const, text: message.text };
  return (
    // A settled message reserves the popup's band above its text, so the popup
    // never covers the row or prompt above. Live rows keep the loader's slot.
    <div data-agent-message="" className={cn("group/agentmsg", enabled && "pt-7")}>
      <div className="relative">
      {children}
      {enabled && <MessageHoverActions
        text={message.text}
        createdAt={message.createdAt}
        timeLabel="Received"
        onSideChat={ctx.openSideChat ? () => ctx.openSideChat?.(from) : undefined}
        onSideChatIntent={ctx.warmSideChat ? () => ctx.warmSideChat?.(from) : undefined}
        onImplementPlan={message.codexPlanReady && !message.retracted && ctx.implementPlanInNewChat
          ? () => ctx.implementPlanInNewChat?.(message.text) : undefined}
        revealClassName="group-focus-within/agentmsg:pointer-events-auto group-focus-within/agentmsg:opacity-100 group-hover/agentmsg:pointer-events-auto group-hover/agentmsg:opacity-100"
      />}
      </div>
    </div>
  );
}
