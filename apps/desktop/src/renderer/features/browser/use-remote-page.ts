// A Browser tab's page that runs on another computer. Main has it, in that computer's own session (electron/remote-hosts/page-tabs.ts),
// and lays it over the window where this tab says.
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { remoteTargetForValue } from "@zeros/protocol/remote-host";
import type { BrowserAppearance } from "@zeros/protocol/browser-tools";
import { REMOTE_PAGE_EVENT, type RemotePageMark, type RemotePageState, type RemotePageStill } from "../../../../shared/remote-pages";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { isLoopbackUrl } from "../../shell/workbench/tabs/localhost-url";
import { useRemoteComputerConnecting } from "../remote-hosts/remote-computer-expired";
import type { PageComputer } from "./remote-page-words";
import { useOverlayCover } from "./use-overlay-cover";

/** False as well when main couldn't be asked: nothing was done then. */
export const askRemotePage = <T = boolean>(args: Record<string, unknown>): Promise<T | false> => nativeInvoke<T>("remote_hosts_page", args).catch(() => false as const);

const none = (tab: string, url: string): RemotePageState => ({
  tab, url, title: "", favicon: null, loading: !!url, arriving: !!url, stands: false, back: false, forward: false, failed: null, refused: null, stopped: false, holds: false, signIn: null, loaded: 0,
});

/** The computer of the workspace, and whether it answers. */
export function usePageComputer(folder: string): PageComputer {
  const connecting = useRemoteComputerConnecting(folder);
  const host = useSyncExternalStore(onRemoteRouterChange, () => {
    const target = remoteTargetForValue(folder);
    return target ? activeRemoteHostBridge()?.host(target.hostId) : undefined;
  }, () => undefined);
  const { name = "That computer", connected = false, recovering, paused } = host ?? {};
  return useMemo(() => ({ name, reach: connected ? "here" : recovering || connecting ? "soon" : "away", ...(paused && { paused }) }), [name, connected, recovering, connecting, paused]);
}

export interface RemotePage {
  state: RemotePageState;
  navigate: (url: string) => void;
  tell: (what: "back" | "forward" | "reload" | "hard-reload" | "stop" | "stay" | "leave" | "trust") => Promise<boolean>;
  signIn: (origin: string, username: string, password: string) => Promise<boolean>;
}

/** It lives as long as its tab is mounted. `openLink`: a link on it that leads to a page of the same computer. */
export function useRemotePage({ tab, folder, url, reach, appearance, openLink }: {
  tab: string; folder: string; url: string; reach: PageComputer["reach"]; appearance: BrowserAppearance | undefined; openLink: (url: string) => void;
}): RemotePage {
  const [state, setState] = useState(() => none(tab, url));
  const latest = useRef({ url, appearance, openLink });
  latest.current = { ...latest.current, appearance, openLink };
  const heard = useRef(false);

  const open = useCallback((to: string) => {
    const target = remoteTargetForValue(folder);
    void (target ? askRemotePage({ do: "open", tab, ...target, url: to }) : Promise.resolve(false)).then(taken => {
      if (!taken && latest.current.url === to) setState(now => ({ ...now, loading: false, arriving: false, refused: { why: "unavailable" } }));
    });
    // A page that is made anew has none yet.
    if (latest.current.appearance) void askRemotePage({ do: "color", tab, to: latest.current.appearance });
  }, [folder, tab]);

  useEffect(() => {
    let over = false;
    const stops = [
      nativeListen<RemotePageState>(REMOTE_PAGE_EVENT, next => { if (!over && next?.tab === tab) setState(next); }),
      nativeListen<{ frameName?: unknown; url?: unknown }>("browser-frame-link", link => { if (!over && link?.frameName === tab && typeof link.url === "string") latest.current.openLink(link.url); }),
    ];
    // Nothing that main says of it may be missed.
    void Promise.all(stops).then(() => {
      if (over) return;
      heard.current = true;
      if (latest.current.url) open(latest.current.url);
    });
    return () => {
      over = true;
      heard.current = false;
      for (const stop of stops) void stop.then(unlisten => unlisten());
      void askRemotePage({ do: "close", tab });
    };
  }, [open, tab]);

  const color = useRef(appearance);
  useEffect(() => {
    if (color.current === appearance) return;
    color.current = appearance;
    void askRemotePage({ do: "color", tab, to: appearance ?? "system" });
  }, [appearance, tab]);

  const navigate = useCallback((to: string) => {
    latest.current.url = to;
    setState(now => ({ ...now, url: to, loading: true, arriving: true, stopped: false, ...(now.url !== to && { failed: null, refused: null }) }));
    if (heard.current) open(to);
  }, [open]);

  // Its computer is back: what it couldn't give is asked for again, and a page that was gone from sight loads anew.
  const was = useRef(reach), { refused, failed } = state, offline = refused?.why === "offline";
  const now = useRef({ failed, url: state.url });
  now.current = { failed, url: state.url };
  useEffect(() => {
    const before = was.current;
    was.current = reach;
    if (reach !== "here") return;
    if (offline) {
      const again = () => void askRemotePage({ do: "again", tab });
      again();
      // The app may know it before the line does.
      const timer = setInterval(again, 3_000);
      return () => clearInterval(timer);
    }
    if (before !== "here" && isLoopbackUrl(now.current.url) && (before === "away" || now.current.failed !== null)) void askRemotePage({ do: "renew", tab });
  }, [reach, offline, tab]);

  const tell = useCallback<RemotePage["tell"]>(what => askRemotePage({ do: what, tab }), [tab]);
  const signIn = useCallback<RemotePage["signIn"]>((origin, username, password) => askRemotePage({ do: "sign-in", tab, origin, username, password }), [tab]);
  return useMemo(() => ({ state, navigate, tell, signIn }), [state, navigate, tell, signIn]);
}

/** Lays the page over the host while `shown`, and none of the app's own overlays lies there. `shown`: it is in sight. `stood`:
 * its picture is there instead, which begins once nobody holds the page any more.
 * `width`: what the page is laid out for, when it is drawn smaller than that. */
export function useRemotePagePlace({ tab, shown: wanted, aside = false, hostRef, width }: { tab: string; shown: boolean; /** Its picture is to be there instead. */ aside?: boolean; hostRef: RefObject<HTMLElement | null>; width?: number }): { shown: boolean; stood: boolean } {
  // Each time it was put away at once, it has to be laid anew, also when nothing covers it in the end.
  const [aways, away] = useReducer((count: number) => count + 1, 0);
  const covered = useOverlayCover(wanted && !aside, hostRef, () => { void askRemotePage({ do: "cover", tab }); away(); });
  const shown = wanted && (aside || !covered), stands = useRef(aside), again = useRef(() => {}), [left, setLeft] = useState(false);
  stands.current = aside;
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!shown || !host) return;
    let frame = 0, last = "";
    const lay = () => {
      const rect = host.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const bounds = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
      const place = { bounds, scale: width ? Math.min(5, Math.max(0.05, rect.width / width)) : 1, ...(stands.current && { aside: true }) }, words = JSON.stringify(place);
      if (words === last) return;
      last = words;
      const laid = askRemotePage({ do: "show", tab, ...place });
      if (stands.current) void laid.then(() => { if (stands.current) setLeft(true); });
    };
    const soon = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(lay); };
    // It also moves without a new size: with the card it is in, and with the column beside it.
    const area = host.closest("[data-browser-deck-area]"), sizes = new ResizeObserver(soon);
    for (const element of [host, area]) if (element) sizes.observe(element);
    const moves = ["resize", "scroll", "transitionend", "transitioncancel"] as const;
    for (const move of moves) window.addEventListener(move, soon, true);
    lay();
    again.current = lay;
    return () => {
      again.current = () => {};
      cancelAnimationFrame(frame);
      sizes.disconnect();
      for (const move of moves) window.removeEventListener(move, soon, true);
      void askRemotePage({ do: "cover", tab });
    };
  }, [shown, aways, tab, hostRef, width]);
  useLayoutEffect(() => { if (!aside) setLeft(false); again.current(); }, [aside]);
  // After the one above: its tab itself went out of sight, and what the page still asks goes with it.
  useLayoutEffect(() => wanted ? () => { void askRemotePage({ do: "hide", tab }); } : undefined, [wanted, tab]);
  const stood = aside && (left || !shown);
  return { shown: shown && !stood, stood };
}

/** A page whose picture doesn't come stands still without a new one. */
const STILL_MS = 400;
/** From one picture of it to the next: a page can give a reason for one at any time. */
const AGAIN_MS = 250;
/** The picture goes on lying under the page, until that is surely back. */
const BACK_MS = 150;
/** For how long somebody waits for one without marks. */
const BARE_MS = 2_000;
type Taken = Omit<RemotePageStill, "picture"> & { picture?: ImageBitmap };
/** `ready`: it can take the page's place. `number`: 0 while there is none. `marks`: what Annotate marks, to be shown over it. Null:
 * that is in the picture, and no part of it may be sent. */
const LIVE = { ready: false, picture: null as ImageBitmap | null, number: 0, marks: null as RemotePageMark[] | null, scroll: undefined as RemotePageStill["scroll"] };

/** Stands the page still for as long as `wanted`: it shows until a picture of it can take its place. That one follows what its
 * picker marks (`onMarks`), and its size, for as long as somebody sees it (`seen`), but never under a hand that holds something
 * on it (`held`). The first one has the marks in it, because the page is still in sight. `stood`: it isn't any more, so that the
 * one without them can come. `bare`: the number of that. */
export function useRemotePageStill({ tab, wanted, seen, held, hostRef, onMarks }: {
  tab: string; wanted: boolean; seen: boolean; held: boolean; hostRef: RefObject<HTMLElement | null>; onMarks: (listener: () => void) => () => void;
}): typeof LIVE & { stood: () => void; bare: () => Promise<number> } {
  const [now, setNow] = useState(LIVE), goOn = useRef(() => {}), aside = useRef(() => {}), later = useRef<Taken | null>(null), waits = useRef<Array<(number: number) => void>>([]);
  const latest = useRef({ seen, held, ...now });
  latest.current = { seen, held, ...now };
  const stand = useCallback((next: Taken) => setNow(before => next.number < before.number ? before
    : { ...before, number: next.number, picture: next.picture ?? before.picture, marks: next.marks ?? null, scroll: next.scroll }), []);
  /** Whether it is one without marks. */
  const look = useCallback(async () => {
    const taken = await askRemotePage<RemotePageStill | null>({ do: "still", tab, than: latest.current.number });
    if (!taken) return false;
    const { picture: packed, ...still } = taken, picture = packed && await createImageBitmap(new Blob([packed as Uint8Array<ArrayBuffer>])).catch(() => null);
    if (picture === null) return false;
    // Also under a hand, as long as nothing of what is there could be sent.
    if (!latest.current.held || !latest.current.marks) stand({ ...still, picture });
    else { later.current?.picture?.close(); later.current = { ...still, picture }; }
    return !!still.marks;
  }, [tab, stand]);
  const bare = useCallback(() => new Promise<number>(done => {
    if (latest.current.marks) return done(latest.current.number);
    waits.current.push(done);
    setTimeout(done, BARE_MS, 0);
  }), []);
  useEffect(() => { if (now.marks) for (const done of waits.current.splice(0)) done(now.number); }, [now]);
  const stood = useCallback(() => aside.current(), []);
  useEffect(() => {
    if (!wanted) return;
    let over = false, taking = false, again = false, away = false, pause: ReturnType<typeof setTimeout> | undefined;
    const ready = () => { clearTimeout(late); if (!over) setNow(before => before.ready ? before : { ...before, ready: true }); };
    const late = setTimeout(ready, STILL_MS);
    const take = async () => {
      if (taking || !latest.current.seen || document.hidden) { again = true; return; }
      taking = true;
      again = false;
      const done = await look();
      ready();
      again ||= away && !done;
      if (!over) pause = setTimeout(() => { taking = false; goOn.current(); }, away ? AGAIN_MS : 0);
    };
    const more = goOn.current = () => { if (again) void take(); };
    aside.current = () => { away = true; void take(); };
    document.addEventListener("visibilitychange", more);
    void take();
    const stop = onMarks(() => void take()), host = hostRef.current;
    let width = host?.clientWidth, height = host?.clientHeight;
    const sizes = new ResizeObserver(() => {
      if (host?.clientWidth === width && host?.clientHeight === height) return;
      width = host?.clientWidth;
      height = host?.clientHeight;
      void take();
    });
    if (host) sizes.observe(host);
    return () => {
      over = true;
      goOn.current = aside.current = () => {};
      document.removeEventListener("visibilitychange", more);
      clearTimeout(late);
      clearTimeout(pause);
      stop();
      sizes.disconnect();
      setNow(before => ({ ...before, ready: false }));
    };
  }, [wanted, hostRef, onMarks, look]);
  useEffect(() => {
    if (held) return;
    if (later.current) stand(later.current);
    later.current = null;
    if (seen) goOn.current();
  }, [seen, held, stand]);
  const { ready, picture } = now;
  // Each one has several megabytes, and the browser would keep them all.
  useEffect(() => picture ? () => picture.close() : undefined, [picture]);
  useEffect(() => {
    if (ready || !picture) return;
    const back = setTimeout(setNow, BACK_MS, LIVE);
    return () => clearTimeout(back);
  }, [ready, picture]);
  return { ...now, stood, bare };
}

/** What the page looks like, for the moments something of the app lies over it. */
export function useRemotePagePicture({ tab, page, shown }: { tab: string; page: string | null; shown: boolean }): string | null {
  const [picture, setPicture] = useState<string | null>(null), of = useRef<string | null>(null), next = useRef(0);
  useEffect(() => {
    if (page === null) {
      of.current = null;
      setPicture(null);
      return;
    }
    if (shown && of.current === page) return;
    let over = false;
    const take = async () => {
      next.current = performance.now() + AGAIN_MS;
      const taken = await askRemotePage<string | null>({ do: "picture", tab });
      if (over || !taken) return;
      of.current = page;
      setPicture(taken);
    };
    const wait = next.current - performance.now();
    let soon: ReturnType<typeof setTimeout> | undefined;
    if (wait > 0) soon = setTimeout(() => void take(), wait); else void take();
    return () => { over = true; clearTimeout(soon); };
  }, [tab, page, shown]);
  return picture;
}
