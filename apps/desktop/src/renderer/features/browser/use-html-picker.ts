// Annotate in a page of Zeros' own, an HTML file or an HTML artifact. Its frame has no origin, so the page is known by its
// window, and an artifact runs scripts of its own beside the picker: all it says is page input (picker-message-guard.ts).
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { HtmlFrameKind } from "../../../../shared/html-frame-name";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { isFromPickerFrame } from "./picker-message-guard";
import { captureFramePart, usePagePicker, type PagePickerOptions, type PickerPage } from "./use-iframe-webview";

export interface HtmlFrame {
  ref: RefObject<HTMLIFrameElement | null>;
  name: string;
  kind: HtmlFrameKind;
  /** The document the app put in it, null while there is none. Another value is another document. */
  document: object | null;
}

export function useHtmlPicker({ ref, name, kind, document: shown }: HtmlFrame, options: PagePickerOptions) {
  const [loaded, setLoaded] = useState<object | null>(null);
  const isLoading = !shown || loaded !== shown;
  /** `asked`: whether this document was given a picker. Until then nothing is said to it, or heard from it. */
  const now = useRef({ asks: 0, asked: false, isLoading });
  now.current.isLoading = isLoading;
  const documents = useRef(0), leave = useRef(() => {});
  const page = useMemo<PickerPage>(() => ({
    viewport: () => ({ width: ref.current?.clientWidth ?? 0, height: ref.current?.clientHeight ?? 0 }),
    keys: () => ({ windowFocused: document.hasFocus(), frameFocused: document.activeElement === ref.current }),
    post: message => { if (now.current.asked) ref.current?.contentWindow?.postMessage(message, "*"); },
    listen: hear => {
      const onMessage = (event: MessageEvent) => {
        if (!now.current.asked || !isFromPickerFrame(event, ref.current?.contentWindow, true)) return;
        // Main reads the person's keys itself (electron/html-frame-keys.ts). The page could only claim that they were pressed.
        if (event.data?.type !== "zeros:picker:toggle-request") hear(event.data, event.origin);
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    },
    inject: () => {
      const ask = ++now.current.asks;
      now.current.asked = true;
      void nativeInvoke<{ ok: boolean }>("html-frame:place-picker", { frameName: name }).catch(() => null).then(placed => {
        // An answer about an earlier start, or a page that is gone, ends nothing.
        if (!placed?.ok && now.current.asks === ask && !now.current.isLoading) leave.current();
      });
    },
    capture: (rect, fit) => captureFramePart(ref.current, name, rect, fit),
    isOwnApp: () => false,
    closedOff: true,
  }), [ref, name]);
  const { pageLoaded, ...picker } = usePagePicker(page, documents, isLoading, options);
  const { designModeActive, setDesignMode } = picker;
  leave.current = () => setDesignMode(false);

  /** For the frame's `load`. */
  const onLoad = () => {
    now.current = { asks: now.current.asks + 1, asked: false, isLoading: false };
    documents.current += 1;
    // An artifact that replaced its page itself: Annotate was for the old one.
    if (!isLoading && kind === "card") return setDesignMode(false);
    setLoaded(shown);
    pageLoaded();
    if (!isLoading && designModeActive) page.inject();
  };
  useEffect(() => {
    if (kind !== "card") return;
    const stop = nativeListen<{ frameName: string }>("html-frame-left", left => { if (left?.frameName === name) leave.current(); });
    return () => void stop.then(unlisten => unlisten());
  }, [kind, name]);
  return { ...picker, state: { isLoading }, onLoad };
}
