// The Browser tab's one stack of bottom cards. Newest in front; up to two
// older ones peek 8px above it. Pointer hover or keyboard focus spreads the
// stack upward, 8px apart, so every card's buttons can be reached. More than
// three wait their turn. Feedback cards leave on their own once their time
// from first showing has run, held while the person is on the stack.

import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { BrowserBottomCard } from "./browser-bottom-card";
import {
  closeBrowserNotice,
  holdBrowserNoticeTimer,
  publishBrowserNoticeLayout,
  runBrowserNoticeAction,
  startBrowserNoticeTimer,
  useBrowserNotices,
  useBrowserNoticeStackInset,
  type StoredBrowserNotice,
} from "./browser-notice-store";

export const BROWSER_NOTICE_VISIBLE = 3;
/** The front card's bottom margin plus the peeks above it. */
const STACK_MARGIN_PX = 12;
const PEEK_PX = 8;

export interface BrowserNoticeStackProps {
  /** The tab's host; its layout is published under it. */
  host: string;
  /** An agent tab's conversation host. */
  conversationHost?: string | null;
  /** Hide the stack while the tab body is hidden. */
  hidden?: boolean;
}

export function BrowserNoticeStack({
  host,
  conversationHost = null,
  hidden = false,
}: BrowserNoticeStackProps) {
  const notices = useBrowserNotices(host, conversationHost);
  const inset = useBrowserNoticeStackInset(host);
  const visible = notices.slice(0, BROWSER_NOTICE_VISIBLE);
  const [hovered, setHovered] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  // A hidden stack gets no pointer leave or blur.
  if (hidden && (hovered || focused)) {
    setHovered(false);
    setFocused(false);
  }
  const spread = visible.length > 1 && (hovered || focused);
  const frontRef = React.useRef<HTMLDivElement | null>(null);
  const [frontHeight, setFrontHeight] = React.useState(0);
  const frontId = visible[0] ? `${visible[0].host}\u0000${visible[0].id}` : "";

  React.useLayoutEffect(() => {
    const front = frontRef.current;
    if (!front) {
      setFrontHeight(0);
      return;
    }
    const measure = () => setFrontHeight(Math.ceil(front.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(front);
    return () => observer.disconnect();
  }, [frontId]);

  const height =
    hidden || visible.length === 0
      ? 0
      : inset + frontHeight + STACK_MARGIN_PX + PEEK_PX * (visible.length - 1);
  React.useLayoutEffect(() => {
    publishBrowserNoticeLayout(host, { height, spread: spread && !hidden });
  }, [height, hidden, host, spread]);
  React.useLayoutEffect(
    () => () => publishBrowserNoticeLayout(host, { height: 0, spread: false }),
    [host],
  );

  // A card that leaves takes focus with it: the keyboard moves on to the
  // next card, or the stack stops counting as in use. Spread ends with the
  // pointer.
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const keys = visible.map((notice) => noticeKey(notice)).join("\u0001");
  React.useLayoutEffect(() => {
    if (visible.length < 2) setHovered(false);
    const list = listRef.current;
    if (!focused || (list && list.contains(document.activeElement))) return;
    const next = list?.querySelector<HTMLElement>("[data-browser-notice] button");
    if (next) next.focus();
    else setFocused(false);
    // `keys` covers every change of the visible cards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys]);

  // The card the person or its owner just removed fades out over the stack.
  const leaving = useLeavingFront(visible[0] ?? null, notices, hidden);

  if (hidden || (visible.length === 0 && !leaving)) return null;
  return (
    <div
      data-slot="browser-bottom-cards"
      data-spread={spread ? "" : undefined}
      className="pointer-events-none absolute inset-x-3 bottom-3 z-2 flex justify-center"
      // Above an inset owner (an agent's pill) that keeps the bottom edge.
      style={inset > 0 ? { bottom: STACK_MARGIN_PX + inset } : undefined}
    >
      <div
        ref={listRef}
        className="pointer-events-auto relative flex w-full max-w-130 flex-col-reverse gap-2"
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setFocused(false);
          }
        }}
      >
        {visible.map((notice, index) => (
          <BrowserNoticeCard
            key={`${notice.host}\u0000${notice.id}`}
            notice={notice}
            depth={index}
            spread={spread}
            paused={hovered || focused}
            cardRef={index === 0 ? frontRef : undefined}
          />
        ))}
        {leaving ? (
          <div
            key={`leaving\u0000${noticeKey(leaving.notice)}\u0000${leaving.generation}`}
            aria-hidden="true"
            {...{ inert: "" }}
            data-browser-notice-leaving=""
            onAnimationEnd={(event) => {
              if (event.target === event.currentTarget) leaving.done();
            }}
            className={cn(
              "animate-out fade-out-0 fill-mode-forwards duration-fast pointer-events-none flex w-full",
              visible.length > 0 ? "absolute inset-x-0 bottom-0 z-2" : "relative",
            )}
          >
            <BrowserBottomCard
              tone={leaving.notice.tone}
              icon={leaving.notice.icon}
              title={leaving.notice.title}
              description={leaving.notice.description}
              whole={leaving.notice.whole}
              body={leaving.notice.body}
              actions={
                leaving.notice.actions?.map((action) => ({
                  ...action,
                  onClick: () => undefined,
                })) as React.ComponentProps<typeof BrowserBottomCard>["actions"]
              }
              onClose={leaving.notice.closable === false ? undefined : () => undefined}
              className="max-w-none"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function noticeKey(notice: StoredBrowserNotice): string {
  return `${notice.host}\u0000${notice.id}`;
}

/** Matches --duration-fast, for when animationend never comes (a hidden
 * document, reduced effects). */
const LEAVE_MS = 120;

/** The front card that just left the host's notices (closed, dismissed or
 * timed out), kept for its fade. A card pushed back by a newer one isn't
 * leaving. */
function useLeavingFront(
  front: StoredBrowserNotice | null,
  notices: readonly StoredBrowserNotice[],
  hidden: boolean,
): { notice: StoredBrowserNotice; generation: number; done: () => void } | null {
  const previous = React.useRef<StoredBrowserNotice | null>(null);
  const generation = React.useRef(0);
  const [leaving, setLeaving] = React.useState<{
    notice: StoredBrowserNotice;
    generation: number;
  } | null>(null);
  const frontKey = front ? noticeKey(front) : "";
  React.useLayoutEffect(() => {
    const before = previous.current;
    previous.current = front;
    if (
      hidden ||
      !before ||
      noticeKey(before) === frontKey ||
      notices.some((notice) => noticeKey(notice) === noticeKey(before))
    ) {
      return;
    }
    generation.current += 1;
    setLeaving({ notice: before, generation: generation.current });
    // Only a change of front card can start a leave.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frontKey, hidden]);
  React.useEffect(() => {
    if (hidden) setLeaving(null);
  }, [hidden]);
  const current = leaving?.generation;
  const done = React.useCallback(() => {
    setLeaving((value) => (value?.generation === current ? null : value));
  }, [current]);
  React.useEffect(() => {
    if (current === undefined) return;
    const timer = window.setTimeout(done, LEAVE_MS + 40);
    return () => window.clearTimeout(timer);
  }, [current, done]);
  return leaving ? { ...leaving, done } : null;
}

// Complete class strings per depth; collapsed, older cards sit behind the
// front one, as tall as it, shifted up and narrowed so their top edge shows.
const BEHIND: Record<number, string> = {
  1: "absolute inset-x-0 top-0 h-full z-1 -translate-y-2 scale-x-96 overflow-hidden",
  2: "absolute inset-x-0 top-0 h-full z-0 -translate-y-4 scale-x-92 overflow-hidden",
};

function BrowserNoticeCard({
  notice,
  depth,
  spread,
  paused,
  cardRef,
}: {
  notice: StoredBrowserNotice;
  depth: number;
  spread: boolean;
  paused: boolean;
  cardRef?: React.Ref<HTMLDivElement>;
}) {
  const { host, id, autoDismissMs } = notice;
  React.useEffect(() => {
    if (!autoDismissMs) return;
    if (!paused) {
      startBrowserNoticeTimer(host, id);
      return;
    }
    holdBrowserNoticeTimer(host, id);
    // Released, or off screen with its tab, the card gets its whole time.
    return () => startBrowserNoticeTimer(host, id);
  }, [autoDismissMs, host, id, paused]);
  const behind = !spread && depth > 0;
  return (
    <div
      ref={cardRef}
      data-browser-notice={id}
      className={cn(
        "animate-in fade-in-0 slide-in-from-bottom-2 duration-base ease-move motion-reduce:slide-in-from-bottom-0 flex w-full origin-top",
        depth === 0 && "relative z-2",
        behind ? BEHIND[depth] : depth > 0 && "relative",
      )}
    >
      <BrowserBottomCard
        tone={notice.tone}
        icon={notice.icon}
        title={notice.title}
        description={notice.description}
        whole={notice.whole}
        body={notice.body}
        actions={
          notice.actions?.map((action, index) => ({
            ...action,
            onClick: () => runBrowserNoticeAction(host, id, index),
          })) as React.ComponentProps<typeof BrowserBottomCard>["actions"]
        }
        onClose={
          notice.closable === false ? undefined : () => closeBrowserNotice(host, id)
        }
        className="max-w-none"
      />
    </div>
  );
}
