// A Browser tab's page that runs on another computer. Main has it, in that computer's own session (electron/remote-hosts/page-tabs.ts),
// and lays it over the window where this tab says.
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { remoteTargetForValue } from "@zeros/protocol/remote-host";
import type { BrowserAppearance } from "@zeros/protocol/browser-tools";
import { REMOTE_PAGE_EVENT, type RemotePageState } from "../../../../shared/remote-pages";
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
  tab, url, title: "", favicon: null, loading: !!url, arriving: !!url, stands: false, back: false, forward: false, failed: null, refused: null, holds: false, signIn: null, loaded: 0,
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
    setState(now => ({ ...now, url: to, loading: true, arriving: true, ...(now.url !== to && { failed: null, refused: null }) }));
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
    if (before !== "here" && isLoopbackUrl(now.current.url) && (before === "away" || now.current.failed !== null)) void askRemotePage({ do: "reload", tab });
  }, [reach, offline, tab]);

  const tell = useCallback<RemotePage["tell"]>(what => askRemotePage({ do: what, tab }), [tab]);
  const signIn = useCallback<RemotePage["signIn"]>((origin, username, password) => askRemotePage({ do: "sign-in", tab, origin, username, password }), [tab]);
  return useMemo(() => ({ state, navigate, tell, signIn }), [state, navigate, tell, signIn]);
}

/** Lays the page over the host while `shown`, and none of the app's own overlays lies there. False: it is out of sight.
 * `width`: what the page is laid out for, when it is drawn smaller than that. */
export function useRemotePagePlace({ tab, shown: wanted, hostRef, width }: { tab: string; shown: boolean; hostRef: RefObject<HTMLElement | null>; width?: number }): boolean {
  // Each time it was put away at once, it has to be laid anew, also when nothing covers it in the end.
  const [aways, away] = useReducer((count: number) => count + 1, 0);
  const covered = useOverlayCover(wanted, hostRef, () => { void askRemotePage({ do: "cover", tab }); away(); });
  const shown = wanted && !covered;
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!shown || !host) return;
    let frame = 0, last = "";
    const lay = () => {
      const rect = host.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const bounds = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
      const place = { bounds, scale: width ? Math.min(5, Math.max(0.05, rect.width / width)) : 1 }, words = JSON.stringify(place);
      if (words === last) return;
      last = words;
      void askRemotePage({ do: "show", tab, ...place });
    };
    const soon = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(lay); };
    // It also moves without a new size: with the card it is in, and with the column beside it.
    const area = host.closest("[data-browser-deck-area]"), sizes = new ResizeObserver(soon);
    for (const element of [host, area]) if (element) sizes.observe(element);
    const moves = ["resize", "scroll", "transitionend", "transitioncancel"] as const;
    for (const move of moves) window.addEventListener(move, soon, true);
    lay();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      for (const move of moves) window.removeEventListener(move, soon, true);
      void askRemotePage({ do: "cover", tab });
    };
  }, [shown, aways, tab, hostRef, width]);
  // After the one above: its tab itself went out of sight, and what the page still asks goes with it.
  useLayoutEffect(() => wanted ? () => { void askRemotePage({ do: "hide", tab }); } : undefined, [wanted, tab]);
  return shown;
}

/** A page whose picture doesn't come stands still without a new one. */
const STILL_MS = 400;
const LIVE = { still: false, picture: null as string | null };

/** Stands the page still for as long as `wanted`: it shows until a picture of how it looks now can take its place. */
export function useRemotePageStill(tab: string, wanted: boolean): typeof LIVE {
  const [now, setNow] = useState(LIVE);
  useEffect(() => {
    if (!wanted) return;
    let over = false;
    const stand = (picture: string | null) => { if (!over) setNow({ still: true, picture }); };
    const late = setTimeout(stand, STILL_MS, null);
    void askRemotePage<string | null>({ do: "picture", tab }).then(async taken => {
      if (taken) await decoded(taken);
      clearTimeout(late);
      stand(taken || null);
    });
    return () => {
      over = true;
      clearTimeout(late);
      setNow(LIVE);
    };
  }, [tab, wanted]);
  return now;
}

async function decoded(picture: string): Promise<void> {
  const image = new Image();
  image.src = picture;
  await image.decode?.().catch(() => {});
}

/** What the page looks like, for the moments something of the app lies over it. */
export function useRemotePagePicture({ tab, page, shown }: { tab: string; page: string | null; shown: boolean }): string | null {
  const [picture, setPicture] = useState<string | null>(null), of = useRef<string | null>(null);
  useEffect(() => {
    if (page === null) {
      of.current = null;
      setPicture(null);
      return;
    }
    if (shown && of.current === page) return;
    let over = false;
    void askRemotePage<string | null>({ do: "picture", tab }).then(taken => {
      if (over || !taken) return;
      of.current = page;
      setPicture(taken);
    });
    return () => { over = true; };
  }, [tab, page, shown]);
  return picture;
}
