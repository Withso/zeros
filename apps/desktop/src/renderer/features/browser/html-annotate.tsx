// Annotate over an HTML file (Files) or an HTML artifact (its card's large view), as in the Browser tab: the button, the blue
// row, and the notes over the page with their cards. Whoever shows the page puts them in their places.
import { useEffect, useRef } from "react";
import { RotateCw } from "lucide-react";
import { nativeListen, useNativeRuntime } from "../../platform/runtime";
import { DropdownMenuItem } from "../../shared/ui/primitives/dropdown-menu";
import type { IconButtonSize } from "../../shared/ui/primitives/icon-button";
import { useShortcut } from "../../state/shortcuts";
import { useWorkspaceDispatch, useWorkspaceStore } from "../../state/workspace-store";
import { useAddsToChat } from "../remote-hosts/adds-to-chat";
import { HTML_NOTES } from "./annotate-html-notes";
import { htmlPageUrl, type HtmlPage } from "./annotate-html-page";
import { AnnotateBar, AnnotateFrameLayer, AnnotateToggleButton, useAnnotateCards } from "./annotate-ui";
import { BrowserNoticeStack } from "./browser-notice-stack";
import { browserShortcutAllowed } from "./browser-shortcuts";
import { useAnnotateSession, type AnnotateSession } from "./use-annotate-session";
import { useDesignModeKeys } from "./use-design-mode-keys";
import { useHtmlPicker, type HtmlFrame } from "./use-html-picker";

export interface HtmlAnnotateOptions {
  frame: HtmlFrame;
  page: HtmlPage;
  /** Whose list of notes. */
  scope: string;
  /** The chat they go to, where that isn't always the one in front. */
  chatId?: string | null;
  /** The page is on screen. */
  active: boolean;
  /** The page with the rows around it, where Annotate's keys work. */
  root: () => Element | null;
  /** A page of the same list that the person asked for. */
  onNavigate?: (pageUrl: string) => void;
  onSent?: () => void;
}
export type HtmlAnnotate = ReturnType<typeof useHtmlAnnotate>;

export function useHtmlAnnotate({ frame, page, scope, chatId, active, root, onNavigate, onSent }: HtmlAnnotateOptions) {
  const electron = useNativeRuntime().ready, dispatch = useWorkspaceDispatch();
  const inFront = useWorkspaceStore(state => state.activeChatId), inDialog = frame.kind === "card";
  const available = useAddsToChat(chatId === undefined ? inFront : chatId, "file", active) && chatId !== null && frame.document !== null;
  const latest = useRef<AnnotateSession | null>(null);
  const picker = useHtmlPicker(frame, {
    active,
    livePicks: true,
    onPinEvent: event => latest.current?.onPinEvent(event),
    onPinsStatus: (pins, page) => latest.current?.onPinsStatus(pins, page),
    onRegionDrag: drag => latest.current?.onRegionDrag(drag),
    onPageScroll: scroll => latest.current?.onPageScroll(scroll),
    onRegionsEscape: () => latest.current?.onRegionsEscape(),
    onRegionKey: key => latest.current?.onRegionKey(key),
  });
  const { designModeActive, setDesignMode } = picker, annotating = available && designModeActive;
  const pageUrl = htmlPageUrl(page), cards = `html-annotate:${frame.name}`;
  const session = useAnnotateSession({
    scope, active, annotating, pageUrl, webview: picker, dispatch, tabFrame: root, place: HTML_NOTES, keepsEdits: true, onSent,
    onNavigate: url => onNavigate?.(url),
    ...(chatId !== undefined && { chat: () => chatId }),
  });
  latest.current = session;
  useAnnotateCards(session, cards);
  useEffect(() => {
    if (!available && designModeActive) setDesignMode(false);
  }, [available, designModeActive, setDesignMode]);

  const enabled = electron && active && available, toggle = () => setDesignMode(!designModeActive);
  useDesignModeKeys({ enabled: enabled && !inDialog, on: designModeActive, toggle, root, escape: session.escape });
  // A tab behind the dialog listens to the same keys.
  useShortcut("browser-design-mode", toggle, { enabled: enabled && inDialog, capture: true, when: browserShortcutAllowed });
  const pressed = useRef(toggle);
  pressed.current = toggle;
  useEffect(() => {
    if (!enabled) return;
    const stop = nativeListen<{ frameName: string }>("html-frame-toggle-annotate", press => { if (press?.frameName === frame.name) pressed.current(); });
    return () => void stop.then(unlisten => unlisten());
  }, [enabled, frame.name]);

  return {
    session, annotating, available, electron, pageUrl, cards, active, toggle, setDesignMode,
    /** For the page's frame. */
    onLoad: picker.onLoad,
    /** For the dialog around it: Esc goes one step back in Annotate, and only then closes the dialog. The dialog hears the key
     * before the note does, which then leaves it alone. */
    onEscapeKeyDown: (event: KeyboardEvent) => {
      if (!annotating) return;
      event.preventDefault();
      if (!event.isComposing && event.keyCode !== 229) session.escape();
    },
  };
}

/** Nothing where the chat's computer takes no files, as in the Browser tab. */
export function HtmlAnnotateButton({ annotate, size }: { annotate: HtmlAnnotate; size: IconButtonSize }) {
  if (!annotate.available) return null;
  return <AnnotateToggleButton size={size} active={annotate.annotating} available disabled={!annotate.electron}
    noteCount={annotate.session.notes.length} onToggle={annotate.toggle} />;
}

/** In place of the row the button was in. */
export function HtmlAnnotateBar({ annotate, onReload, dense }: { annotate: HtmlAnnotate; onReload: () => void; dense?: boolean }) {
  return <AnnotateBar session={annotate.session} pageUrl={annotate.pageUrl} dense={dense} onLeave={() => annotate.setDesignMode(false)}
    menuLabel="More page actions" menu={<DropdownMenuItem onSelect={onReload}>
      <RotateCw aria-hidden="true" />
      <span className="flex-1">Reload</span>
    </DropdownMenuItem>} />;
}

/** Over the page's frame, in the same box. */
export function HtmlAnnotateLayer({ annotate }: { annotate: HtmlAnnotate }) {
  return <>
    {annotate.annotating && <AnnotateFrameLayer session={annotate.session} />}
    <BrowserNoticeStack host={annotate.cards} hidden={!annotate.active} />
  </>;
}
