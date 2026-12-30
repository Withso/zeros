// Annotate in a page that main has: what this window's own pages do (use-iframe-webview.ts), only that its picker speaks to main.
import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { REMOTE_PAGE_PICKER_EVENT, type RemotePagePart, type RemotePagePicks, type RemotePageRect, type RemotePageState } from "../../../../shared/remote-pages";
import { nativeListen } from "../../platform/runtime";
import type { AnnotateRect } from "./annotate-model";
import { clampPoint } from "./annotate-region";
import { regionSizeLook } from "./annotate-region-layer";
import { PICKER_REGION_MIN, isPickerPageUrl, isPickerSenderOrigin, type PickerRegionDrag } from "./picker-message-guard";
import type { AnnotateSession } from "./use-annotate-session";
import { usePagePicker, type PagePickerOptions, type PickerPage, type PickerPress } from "./use-iframe-webview";
import { askRemotePage } from "./use-remote-page";

/** What it says when it has marked something else, or shows another part of the page. */
const MARKS = /^zeros:picker:(picks-changed|pins-status|page-scroll)$/;
/** What it says when the person did something in the page, or left Annotate there. */
const DONE = /^zeros:picker:(single-selected|batch-selected|picks-changed|pin-hover|pin-click|pins-status|region-drag|space-held|exited)$/;
/** What it says to what this window asks of it, and for how long that may take. */
const ANSWERS: Record<string, readonly string[] | undefined> = {
  "move-pick": ["picks-changed"], "set-pins": ["pins-status"], "press-at": ["picks-changed", "single-selected", "pin-click"], "flush-batch": ["picks-changed", "batch-selected"],
}, ANSWER_MS = 1_000;
/** A press that picks nothing isn't answered. */
const PRESS_MS = 300;
const overlaps = (a: RemotePageRect, b: RemotePageRect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
/** The picture that stands in the page's place. `look`: where the page looks different now than on picture `than`. */
export interface StandingPicture { number: number; look: (than: number, drawn?: boolean) => Promise<RemotePageRect[] | null> }
const parsed = (text: string): { type?: unknown } | null => { try { return JSON.parse(text) as { type?: unknown } | null; } catch { return null; } };

/** `hostRef`: where the page lies, as wide as what it is laid out for. `still`: a picture stands there instead. Nobody can do
 * anything in the page then, so it is heard only on what it was asked. */
export function useRemotePicker(tab: string, hostRef: RefObject<HTMLElement | null>, { url, arriving, loaded }: RemotePageState, still: RefObject<StandingPicture | null>, options: PagePickerOptions) {
  const latest = useRef({ url, loaded });
  latest.current = { url, loaded };
  const marks = useRef(new Set<() => void>());
  const onMarks = useCallback((listener: () => void) => { marks.current.add(listener); return () => { marks.current.delete(listener); }; }, []);
  const keys = useRef(false), hear = useRef<Parameters<PickerPage["listen"]>[0] | null>(null), documents = useRef(0), asked = useRef(new Map<unknown, number>()), collects = useRef(false);
  /** The picture that was pressed on last, and who waits for what the page says to it. */
  const pressedOn = useRef(0), answered = useRef(() => {});
  const page = useMemo<PickerPage>(() => ({
    viewport: () => ({ width: hostRef.current?.clientWidth ?? 0, height: hostRef.current?.clientHeight ?? 0 }),
    keys: () => ({ windowFocused: keys.current, frameFocused: keys.current }),
    post: message => {
      if (!latest.current.loaded || !isPickerPageUrl(latest.current.url)) return;
      const op = String(message.type).slice("zeros:picker:".length);
      if (op === "press-at" && message.shift) collects.current = true;
      if (op === "move-pick") pressedOn.current = 0;
      // ⇧ also comes up after a capital letter, which asks for nothing.
      if (op !== "flush-batch" || collects.current) for (const answer of ANSWERS[op] ?? []) asked.current.set(`zeros:picker:${answer}`, performance.now() + ANSWER_MS);
      if (op === "flush-batch") collects.current = false;
      void askRemotePage({ do: "say", tab, message });
      for (const changed of marks.current) changed();
    },
    listen: next => { hear.current = next; return () => { hear.current = null; }; },
    inject: () => void askRemotePage({ do: "inject", tab }),
    dragSize: regionSizeLook,
    // What was picked on a picture is sent as it was there.
    capture: async (rect, fit) => await askRemotePage<RemotePagePart>({ do: "part", tab, rect, fit, ...(!fit && still.current && pressedOn.current && { still: pressedOn.current }) }) || {},
    // Its page is somebody else's, so an ⌥ click is looked at before it's in the chat, like any other.
    isOwnApp: () => false,
  }), [hostRef, tab, still]);
  useEffect(() => {
    const stop = nativeListen<RemotePagePicks>(REMOTE_PAGE_PICKER_EVENT, heard => {
      if (heard?.tab !== tab) return;
      keys.current = heard.keys;
      if (!isPickerSenderOrigin(heard.origin)) return;
      const said = heard.said.map(parsed).filter(message => !still.current || !DONE.test(String(message?.type)) || performance.now() < (asked.current.get(message?.type) ?? 0));
      for (const message of said) hear.current?.(message, heard.origin);
      if (said.some(message => ANSWERS["press-at"]!.includes(String(message?.type).slice("zeros:picker:".length)))) answered.current();
      if (said.some(message => MARKS.test(String(message?.type)))) for (const changed of marks.current) changed();
    });
    return () => void stop.then(unlisten => unlisten());
  }, [tab, still]);

  const isLoading = arriving || !loaded, { pageLoaded, ...picker } = usePagePicker(page, documents, isLoading, options);
  const fresh = useRef(pageLoaded);
  fresh.current = pageLoaded;
  // Also for a page that came so quickly that this window never heard of its loading.
  useEffect(() => {
    documents.current += 1;
    if (loaded) fresh.current();
  }, [loaded]);
  const { captureRegion, pressAt: press } = picker;
  /** A press on the picture does what it does in the page, where that still looks the same, and nothing anywhere else. */
  const pressAt = useCallback(async (at: PickerPress) => {
    const seen = still.current, changed = seen && await seen.look(seen.number);
    if (!changed || !still.current) return;
    pressedOn.current = seen.number;
    await new Promise<void>(done => {
      answered.current = done;
      setTimeout(done, PRESS_MS);
      press({ ...at, changed });
    });
  }, [press, still]);
  /** What stands in a part of the picture now is what is sent of it, whatever the page does meanwhile. The page gives the same
   * without its marks, and what is in there, as long as it still looks that way. Null: the page itself is in sight. */
  const sees = useCallback((rect: AnnotateRect) => {
    const seen = still.current;
    if (!seen?.number) return null;
    const cut = askRemotePage<RemotePagePart>({ do: "part", tab, rect, fit: true, still: seen.number });
    return async () => {
      const live = await captureRegion(rect), { dataUrl, box } = await cut || {};
      if (!dataUrl || live?.screenshot === dataUrl) return live;
      const changed = live?.screenshot ? await seen.look(seen.number, true) : null;
      return changed && !changed.some(part => overlaps(part, rect)) ? live : { screenshot: dataUrl, box, elements: [] };
    };
  }, [captureRegion, still, tab]);
  return { ...picker, pressAt, sees, state: { isLoading, document: loaded }, onMarks };
}

const within = ({ x, y, width, height }: AnnotateRect, host: HTMLElement | null, { clientX, clientY }: { clientX: number; clientY: number }) => {
  if (!host) return false;
  const box = host.getBoundingClientRect(), left = clientX - box.left, top = clientY - box.top;
  return left >= x && left <= x + width && top >= y && top <= y + height;
};

/** A pin's preview stands over a picture of the page, so the page can't say that the pointer left the pin. */
export function useStillPin({ hostRef, rect, still, stay, leave }: {
  hostRef: RefObject<HTMLElement | null>; rect: AnnotateRect | null; still: boolean; stay: () => void; leave: () => void;
}): (at: { clientX: number; clientY: number }) => boolean {
  useEffect(() => {
    if (!still) return;
    let there = true;
    const move = (event: MouseEvent) => {
      const now = (event.target instanceof Element && !!event.target.closest("[data-annotate-pin-preview]")) || (!!rect && within(rect, hostRef.current, event));
      if (now === there) return;
      there = now;
      if (now) stay(); else leave();
    };
    const out = () => { if (there) { there = false; leave(); } };
    document.addEventListener("pointermove", move, true);
    document.documentElement.addEventListener("pointerleave", out);
    return () => {
      document.removeEventListener("pointermove", move, true);
      document.documentElement.removeEventListener("pointerleave", out);
    };
  }, [hostRef, rect, still, stay, leave]);
  return at => !!rect && within(rect, hostRef.current, at);
}

/** A press on the page that stands still does what it does in the live page: a drag frames a part of it for the same note,
 * and one that goes nowhere picks what is there. `hold`: 1 as it begins and -1 once it is done, so that the page stands still
 * until then. `page`: the document it began on. `gone`: that is, or the person uses it. */
export function useStillPress({ hostRef, page, gone, hold, onRegionDrag, pageScroll, pressAt }: { hostRef: RefObject<HTMLElement | null>; page: number; gone: boolean; hold: (by: 1 | -1) => void; pressAt: (at: PickerPress) => Promise<void> } & Pick<AnnotateSession, "onRegionDrag" | "pageScroll">) {
  const over = useRef(() => {});
  useEffect(() => () => over.current(), [page]);
  useEffect(() => { if (gone) over.current(); }, [gone]);
  return (from: { clientX: number; clientY: number; shiftKey: boolean; altKey: boolean }): void => {
    const host = hostRef.current;
    if (!host) return;
    over.current();
    hold(1);
    const box = host.getBoundingClientRect(), size = { width: host.clientWidth, height: host.clientHeight };
    const at = ({ clientX, clientY }: { clientX: number; clientY: number }) => clampPoint({ x: Math.round(clientX - box.left), y: Math.round(clientY - box.top) }, size);
    const start = at(from);
    let end = start, drags = false;
    const tell = (phase: PickerRegionDrag["phase"]) => {
      if (drags) onRegionDrag({ phase, rect: { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) }, scroll: pageScroll.get() });
    };
    const move = (event: PointerEvent) => {
      end = at(event);
      drags ||= Math.hypot(end.x - start.x, end.y - start.y) >= PICKER_REGION_MIN;
      tell("move");
    };
    const up = (event: PointerEvent) => {
      move(event);
      const { width, height } = { width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
      const done = drags ? null : pressAt({ ...start, shift: from.shiftKey, alt: from.altKey });
      stop(width >= PICKER_REGION_MIN && height >= PICKER_REGION_MIN ? "end" : "cancel", done);
    };
    const cancel = () => stop("cancel");
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !drags) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    };
    const stop = (phase: "end" | "cancel", done: Promise<void> | null = null) => {
      over.current = () => {};
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("keydown", key, true);
      tell(phase);
      if (done) void done.finally(() => hold(-1)); else hold(-1);
    };
    over.current = cancel;
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", key, true);
  };
}
