// ──────────────────────────────────────────────────────────
// useStickyBottom — chat-style auto-scroll with unstick
// ──────────────────────────────────────────────────────────
//
// Replaces unconditional `scrollTop = scrollHeight` updates with a bounded
// chat-following model that respects a user who has scrolled away from the end.
//
// Behavior:
//   - When the user is within `threshold` (default 32px) of
//     the bottom, new content auto-scrolls them to the new
//     bottom. Feels like the chat is following along.
//   - The moment they scroll up past that threshold, auto-
//     scroll disengages. They can read freely while content
//     keeps streaming below.
//   - When they scroll back to within threshold, it re-
//     engages. Returning to bottom always means "follow."
//
// Keep reader intent separate from transient layout and smooth-scroll
// geometry. React content updates and asynchronous layout both follow the
// tail; a reader gesture cancels that following immediately. A latest jump
// retains its destination through intermediate scroll events, then resolves
// the current bottom when the native animation ends.
//
// Returns:
//   isAtBottom — for UI (jump-to-latest pill visibility)
//   jumpToBottom(smooth?) — for buttons + keybinds
// ──────────────────────────────────────────────────────────

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ActivityScope } from "../../shared/ui/loading/activity-scope";
import { layoutScrollHeight } from "../../shared/ui/motion/soft-motion";
import { beginChatScrollNavigation, CHAT_SCROLL_NAVIGATION_EVENT, type ChatScrollNavigation } from "./chat-scroll-navigation";

export interface StickyBottomState {
  /** True when the scroll position is within `threshold` of the
   *  bottom. Drives the visibility of the "Jump to latest" pill. */
  isAtBottom: boolean;
  /** Programmatic scroll-to-bottom. Used by the jump pill
   *  and any "fresh chat opened" auto-snap. */
  jumpToBottom: (smooth?: boolean) => void;
}

export interface StickyBottomOptions {
  /** Distance-from-bottom in px below which we consider the user
   *  "at bottom" and auto-scroll on new content. Defaults to 32px.
   *  Smaller values feel pickier; larger values catch more
   *  partial-scroll cases. */
  threshold?: number;
  /** False while this chat is a hidden retained layer (workspace switched
   *  away, Home route). The transcript's turns use content-visibility:auto,
   *  so a hidden chat's layout COLLAPSES to intrinsic-size estimates — the
   *  browser clamps scrollTop and fires scroll/resize events that would
   *  otherwise overwrite stickRef/isAtBottom with garbage ("every hidden
   *  chat reads as at-bottom"). While disabled, measurement and the
   *  auto-snap both freeze; the pre-hide reading state survives untouched
   *  and re-measurement happens on re-enable (post-restore, post-paint). */
  enabled?: boolean;
  /** Seed for the at-bottom state before the first real measurement. A chat
   *  that mounts HIDDEN (intent-prepared view, background pane) is never
   *  measured until it's revealed, so the default `true` would mark a
   *  mid-transcript restore as a tail-follower and snap it to the bottom on
   *  the first content change after reveal. The consumer knows better: it
   *  seeds from the saved position's own atBottom flag. Read once at mount. */
  initialAtBottom?: boolean;
  /** The last N px of scrollHeight that are NOT content (2026-07-16):
   *  the checkpoint rail's bottom spacer — blank scroll room grown so
   *  a clicked user prompt can rest at the viewport top even when the
   *  content below it is shorter than a screen. While non-zero:
   *  - "bottom" means the CONTENT bottom (scrollHeight - inset), for
   *    both isAtBottom and jumpToBottom. A viewport parked inside the
   *    blank region reads as at-bottom (everything IS on screen), so
   *    the jump pill stays hidden — and stays hidden while streaming
   *    fills the blank, because the rail shrinks the spacer 1:1 with
   *    growth and the content-relative distance never goes positive
   *    until real content passes the fold.
   *  - the auto-snap is suspended entirely. The reader deliberately
   *    framed a checkpoint at the top; snapping into the blank would
   *    yank that framing on every stream chunk. The rail owns the
   *    viewport-stability contract for this window (maxScroll pinned
   *    to the checkpoint's target), and normal following resumes the
   *    moment the spacer is gone. */
  bottomInsetPx?: number;
}

/**
 * Hook the scroll container element directly and pass an array
 * of dependencies that mark "new content arrived" (typically
 * `[messages, status, pendingPermission]`). The effect runs on
 * each dep change and snaps to bottom only when the user was
 * at-or-near the bottom before the change.
 *
 * Pass the element via state-tracked callback ref (not RefObject)
 * so the hook re-runs once the element mounts. RefObjects don't
 * trigger re-renders when `.current` changes, which would leave
 * the hook permanently stuck on `null`.
 */
export function useStickyBottom(
  scrollEl: HTMLElement | null,
  contentDeps: unknown[],
  options: StickyBottomOptions = {},
): StickyBottomState {
  const threshold = options.threshold ?? 32;
  const enabled = options.enabled ?? true;
  /** Ref mirror so the content-change layout effect can honor the freeze
   *  without threading `enabled` through its dependency array. */
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const [isAtBottom, setIsAtBottom] = useState(options.initialAtBottom ?? true);
  const local = useContext(ActivityScope) !== undefined;
  // An eager React bailout still queues its updater until the next render.
  // Keep the last published UI value separate from reader intent so unchanged
  // Local resize measurements never enter that queue while only a leaf streams.
  const publishedBottomRef = useRef(options.initialAtBottom ?? true);
  /** Mirror of isAtBottom kept in a ref so the layout-effect can
   *  read the user's pre-render intent without triggering an extra
   *  re-render of the hook's consumer. */
  const stickRef = useRef(options.initialAtBottom ?? true);
  /** Reader intent, also published on the scroller (`data-follows-tail`) so
   * motion inside it can tell a scroll that will follow the tail from one
   * that will not (shared/ui/motion/soft-motion.ts). */
  const setFollowing = useCallback((value: boolean) => {
    stickRef.current = value;
    // A checkpoint's bottom inset suspends the follow (see the option doc).
    const published = String(value && insetRef.current === 0);
    if (scrollEl?.dataset && scrollEl.dataset.followsTail !== published) scrollEl.dataset.followsTail = published;
  }, [scrollEl]);
  /** Inset read through a ref everywhere: it changes on every spacer
   *  resize tick during streaming, and going through deps would tear
   *  down / re-subscribe the scroll listener + ResizeObserver each
   *  time (and re-mint jumpToBottom's identity). */
  const insetRef = useRef(options.bottomInsetPx ?? 0);
  insetRef.current = options.bottomInsetPx ?? 0;

  // Native smooth scrolling emits intermediate scroll events. They describe
  // animation progress, not a reader leaving the tail. Keep that intent until
  // scrollend, then resolve the latest geometry (which may have changed).
  const jumpingRef = useRef(false);
  const readingNavigationRef = useRef(false);
  const readingTargetRef = useRef<number | undefined>(undefined);
  const cancelJumpRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!scrollEl || !enabled) return;
    let lastHeight = layoutScrollHeight(scrollEl);
    let lastViewport = scrollEl.clientHeight;
    // Where the chat stood when a button went down on its text. A click and a
    // selection need the words to stay under the pointer: nothing follows then.
    let pressedAt: number | null = null;
    let endPress = () => {};
    const measure = (resized = false) => {
      if (!enabledRef.current || scrollEl.clientHeight === 0) return;
      if (pressedAt !== null) {
        if (scrollEl.scrollTop >= pressedAt - 1) return;
        // A selection dragged past the top scrolls up: the reader left the end.
        endPress();
      }
      const geometryChanged =
        lastHeight !== layoutScrollHeight(scrollEl) ||
        lastViewport !== scrollEl.clientHeight;
      // Text smoothing, image decoding and content-visibility layout happen
      // after React's content effect. Follow these resizes too, without
      // treating them as reader scrolls. A user gesture clears stickRef first.
      if (
        (resized || geometryChanged) && stickRef.current &&
        !jumpingRef.current && insetRef.current === 0
      ) {
        scrollEl.scrollTop = layoutScrollHeight(scrollEl) - scrollEl.clientHeight;
      }
      lastHeight = layoutScrollHeight(scrollEl);
      lastViewport = scrollEl.clientHeight;
      const atBottom =
        layoutScrollHeight(scrollEl) - insetRef.current - scrollEl.scrollTop -
        scrollEl.clientHeight <= threshold;
      // Scrollend can still belong to the navigation we just interrupted.
      // Release reading suppression on actual departure or arrival at its
      // intended target. Checkpoint blank space separately suspends snapping.
      const readingTarget = readingTargetRef.current;
      const reachedReadingTarget = readingTarget !== undefined && Math.abs(
        scrollEl.scrollTop - Math.max(0, Math.min(readingTarget, scrollEl.scrollHeight - scrollEl.clientHeight)),
      ) <= 1;
      const enteringCheckpointTail = insetRef.current > 0 && readingTarget !== undefined &&
        // A short chat's content tail can be above zero. Home still means
        // reading upward out of its spacer, not following new output.
        readingTarget >= scrollEl.scrollTop &&
        readingTarget >= scrollEl.scrollHeight - insetRef.current - scrollEl.clientHeight;
      if (readingNavigationRef.current && (!atBottom || enteringCheckpointTail || reachedReadingTarget)) {
        readingNavigationRef.current = false;
      }
      // A single layout burst can outgrow the remaining checkpoint blank
      // space before the rail commits its smaller inset. Retain following
      // through that resize; the first zero-inset pass can catch up.
      const awaitingSpacerResize = stickRef.current && insetRef.current > 0 &&
        (resized || geometryChanged);
      if (!jumpingRef.current && !readingNavigationRef.current && !awaitingSpacerResize) {
        setFollowing(atBottom);
      }
      if (!local || publishedBottomRef.current !== atBottom) {
        publishedBottomRef.current = atBottom;
        setIsAtBottom((prev) => (prev === atBottom ? prev : atBottom));
      }
    };
    let gestureFrame = 0;
    const onScroll = () => measure();
    const onGesture = () => {
      cancelJumpRef.current();
      if (readingNavigationRef.current) {
        scrollEl.scrollTo({ top: scrollEl.scrollTop, behavior: "instant" });
      }
      readingNavigationRef.current = false;
      setFollowing(false);
      // A click or a downward wheel at the very end may not emit scroll.
      // Re-measure after the browser/React handles the gesture so following
      // does not remain disabled when the reader never actually moved away.
      if (gestureFrame) cancelAnimationFrame(gestureFrame);
      gestureFrame = requestAnimationFrame(() => {
        gestureFrame = 0;
        measure();
      });
    };
    const down = new Set<number>();
    const onPress = (event: PointerEvent) => {
      // Another finger joins the press: it ends when all of them are up.
      if (pressedAt !== null) {
        down.add(event.pointerId);
        return;
      }
      const following = stickRef.current && !jumpingRef.current && !readingNavigationRef.current;
      onGesture();
      // On the chat's own box it is the scroll bar, whose release is not told.
      if (!following || event.target === scrollEl) return;
      const press = new AbortController();
      pressedAt = scrollEl.scrollTop;
      down.clear();
      down.add(event.pointerId);
      endPress = () => {
        press.abort();
        pressedAt = null;
        endPress = () => {};
      };
      // Before the click, which decides by itself whether the chat follows on.
      const release = () => {
        endPress();
        setFollowing(true);
        measure();
      };
      const up = ({ pointerId }: PointerEvent) => {
        if (down.delete(pointerId) && !down.size) release();
      };
      const options = { capture: true, passive: true, signal: press.signal };
      window.addEventListener("pointerup", up, options);
      window.addEventListener("pointercancel", up, options);
      window.addEventListener("blur", release, { signal: press.signal });
      window.addEventListener("pointermove", (move) => { if (!move.buttons) up(move); }, options);
    };
    const onNavigation = (event: Event) => {
      endPress();
      cancelJumpRef.current();
      const { follow = false, target } = (event as CustomEvent<ChatScrollNavigation>).detail ?? {};
      readingTargetRef.current = target;
      readingNavigationRef.current = !follow;
      setFollowing(follow);
      // A navigation can spend its first frame at the old bottom. Unlike a
      // no-motion gesture, it must not re-arm following before it moves.
      if (gestureFrame) cancelAnimationFrame(gestureFrame);
      gestureFrame = 0;
      if (!follow) measure();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Enter"].includes(event.key)) {
        onGesture();
      }
    };
    scrollEl.addEventListener(CHAT_SCROLL_NAVIGATION_EVENT, onNavigation);
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    scrollEl.addEventListener("wheel", onGesture, { passive: true });
    scrollEl.addEventListener("touchstart", onGesture, { passive: true });
    scrollEl.addEventListener("pointerdown", onPress, { passive: true });
    scrollEl.addEventListener("click", onGesture, { passive: true });
    scrollEl.addEventListener("keydown", onKeyDown);
    const ro = typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => measure(true));
    ro?.observe(scrollEl);
    const content = scrollEl.firstElementChild;
    if (content) ro?.observe(content);
    setFollowing(stickRef.current);
    measure();
    return () => {
      endPress();
      cancelJumpRef.current();
      if (gestureFrame) cancelAnimationFrame(gestureFrame);
      readingNavigationRef.current = false;
      scrollEl.removeEventListener(CHAT_SCROLL_NAVIGATION_EVENT, onNavigation);
      scrollEl.removeEventListener("scroll", onScroll);
      scrollEl.removeEventListener("wheel", onGesture);
      scrollEl.removeEventListener("touchstart", onGesture);
      scrollEl.removeEventListener("pointerdown", onPress);
      scrollEl.removeEventListener("click", onGesture);
      scrollEl.removeEventListener("keydown", onKeyDown);
      ro?.disconnect();
    };
  }, [scrollEl, threshold, enabled, local, setFollowing]);

  // Snap to bottom on content change, but only when the user was
  // already there before the change. useLayoutEffect runs after
  // DOM mutation but before paint, so the user never sees the
  // intermediate "stuck above the new bottom" frame.
  //
  // First run is skipped — initial scroll position is the consumer's
  // responsibility (snap-to-bottom on chat-open OR restore from
  // per-chat scroll memory). Without this guard, mounting on a chat
  // with saved-scroll above bottom would cause a one-frame flash:
  // hook snaps to bottom → consumer's restore effect then jumps to
  // saved. Let the consumer own the initial position; the hook only
  // handles ongoing content-arrival.
  const firstContentRunRef = useRef(true);
  useLayoutEffect(() => {
    if (firstContentRunRef.current) {
      firstContentRunRef.current = false;
      return;
    }
    // Frozen while the chat is a hidden retained layer — a snap against the
    // content-visibility-collapsed layout would be wrong, and the reveal
    // path (reattach restore) owns the next position.
    if (!enabledRef.current) return;
    if (!stickRef.current || jumpingRef.current) return;
    if (!scrollEl) return;
    // Snap suspended while a bottom inset is active — see the option
    // doc. (Following resumes automatically: once the inset is gone
    // the next content change lands here again.)
    if (insetRef.current > 0) return;
    scrollEl.scrollTop = layoutScrollHeight(scrollEl) - scrollEl.clientHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, contentDeps);

  const jumpToBottom = useCallback(
    (smooth = true) => {
      if (!scrollEl || !enabledRef.current || scrollEl.clientHeight === 0) return;
      beginChatScrollNavigation(scrollEl, { follow: true });
      cancelJumpRef.current();
      readingNavigationRef.current = false;
      const target = () => Math.max(
        0, layoutScrollHeight(scrollEl) - insetRef.current - scrollEl.clientHeight,
      );
      const finish = () => {
        scrollEl.removeEventListener("scrollend", finish);
        cancelJumpRef.current = () => {};
        jumpingRef.current = false;
        if (!enabledRef.current || scrollEl.clientHeight === 0) return;
        scrollEl.scrollTo({ top: target(), behavior: "instant" });
        setFollowing(true);
        if (!local || !publishedBottomRef.current) {
          publishedBottomRef.current = true;
          setIsAtBottom(true);
        }
      };
      setFollowing(true);
      if (
        !smooth || Math.abs(scrollEl.scrollTop - target()) <= 1 ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        finish();
        return;
      }
      jumpingRef.current = true;
      scrollEl.addEventListener("scrollend", finish);
      cancelJumpRef.current = () => {
        scrollEl.removeEventListener("scrollend", finish);
        cancelJumpRef.current = () => {};
        jumpingRef.current = false;
        // Stop the browser animation as well as our eventual correction.
        scrollEl.scrollTo({ top: scrollEl.scrollTop, behavior: "instant" });
      };
      scrollEl.scrollTo({ top: target(), behavior: "smooth" });
      // isAtBottom describes actual geometry, not the destination. Publishing
      // true here would let AgentChat trim paged history during the animation.
    },
    [scrollEl, local, setFollowing],
  );

  return { isAtBottom, jumpToBottom };
}
