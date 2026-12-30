// Annotate in a page that main has: what this window's own pages do (use-iframe-webview.ts), only that its picker speaks to main.
import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { REMOTE_PAGE_PICKER_EVENT, type RemotePagePart, type RemotePagePicks, type RemotePageState } from "../../../../shared/remote-pages";
import { nativeListen } from "../../platform/runtime";
import type { AnnotateRect } from "./annotate-model";
import { isPickerPageUrl, isPickerSenderOrigin } from "./picker-message-guard";
import { usePagePicker, type PagePickerOptions, type PickerPage } from "./use-iframe-webview";
import { askRemotePage } from "./use-remote-page";

/** What it says when it has marked something else. */
const MARKS = /^zeros:picker:(picks-changed|pins-status)$/;
/** What it says when the person did something in the page, or left Annotate there. */
const DONE = /^zeros:picker:(single-selected|batch-selected|picks-changed|pin-hover|pin-click|pins-status|space-held|exited)$/;
/** What it says to what this window asks of it, and for how long that may take. */
const ANSWERS: Record<string, string | undefined> = { "zeros:picker:move-pick": "zeros:picker:picks-changed", "zeros:picker:set-picks": "zeros:picker:picks-changed", "zeros:picker:set-pins": "zeros:picker:pins-status" }, ANSWER_MS = 1_000;
const parsed = (text: string): { type?: unknown } | null => { try { return JSON.parse(text) as { type?: unknown } | null; } catch { return null; } };

/** `hostRef`: where the page lies, as wide as what it is laid out for. `still`: a picture stands there instead. Nobody can do
 * anything in the page then, so it is heard only on what it was asked. */
export function useRemotePicker(tab: string, hostRef: RefObject<HTMLElement | null>, { url, arriving, loaded }: RemotePageState, still: RefObject<boolean>, options: PagePickerOptions) {
  const latest = useRef({ url, loaded });
  latest.current = { url, loaded };
  const marks = useRef(new Set<() => void>());
  const onMarks = useCallback((listener: () => void) => { marks.current.add(listener); return () => { marks.current.delete(listener); }; }, []);
  const keys = useRef(false), hear = useRef<Parameters<PickerPage["listen"]>[0] | null>(null), documents = useRef(0), asked = useRef(new Map<unknown, number>());
  const page = useMemo<PickerPage>(() => ({
    viewport: () => ({ width: hostRef.current?.clientWidth ?? 0, height: hostRef.current?.clientHeight ?? 0 }),
    keys: () => ({ windowFocused: keys.current, frameFocused: keys.current }),
    post: message => {
      if (!latest.current.loaded || !isPickerPageUrl(latest.current.url)) return;
      const answer = ANSWERS[String(message.type)];
      if (answer) asked.current.set(answer, performance.now() + ANSWER_MS);
      void askRemotePage({ do: "say", tab, message });
      for (const changed of marks.current) changed();
    },
    listen: next => { hear.current = next; return () => { hear.current = null; }; },
    inject: () => void askRemotePage({ do: "inject", tab }),
    capture: async (rect, fit) => await askRemotePage<RemotePagePart>({ do: "part", tab, rect, fit }) || {},
    // Its page is somebody else's, so an ⌥ click is looked at before it's in the chat, like any other.
    isOwnApp: () => false,
  }), [hostRef, tab]);
  useEffect(() => {
    const stop = nativeListen<RemotePagePicks>(REMOTE_PAGE_PICKER_EVENT, heard => {
      if (heard?.tab !== tab) return;
      keys.current = heard.keys;
      if (!isPickerSenderOrigin(heard.origin)) return;
      const said = heard.said.map(parsed).filter(message => !still.current || !DONE.test(String(message?.type)) || performance.now() < (asked.current.get(message?.type) ?? 0));
      for (const message of said) hear.current?.(message, heard.origin);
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
  return { ...picker, state: { isLoading }, onMarks };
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
