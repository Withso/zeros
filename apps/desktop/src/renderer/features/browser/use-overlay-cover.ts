import { useEffect, useRef, useState, type RefObject } from "react";
import { listenForNativeSurfaceOverlayIntent } from "../../shared/ui/native-surface-overlay";
import { nativeBrowserOverlayCoversSurface } from "./native-browser-overlay";

/** Whether an overlay crosses the host, over which a native page lies (14A). `park` runs in the event that opens one,
 * before its first paint; the rectangle check then brings the page back if the overlay landed elsewhere. */
export function useOverlayCover(enabled: boolean, hostRef: RefObject<HTMLElement | null>, park: () => void): boolean {
  const [covered, setCovered] = useState(false);
  const latest = useRef(park);
  latest.current = park;
  useEffect(() => {
    if (!enabled) {
      setCovered(false);
      return;
    }
    const measure = () => {
      const host = hostRef.current;
      return host
        ? nativeBrowserOverlayCoversSurface(
            // What stands in the host itself knows of the page.
            { querySelectorAll: (selector) => [...document.querySelectorAll(selector)].filter((overlay) => !host.contains(overlay)) },
            () => host.getBoundingClientRect(),
            { width: window.innerWidth, height: window.innerHeight },
          )
        : false;
    };
    const refresh = () => setCovered(measure());
    refresh();
    const observer = new MutationObserver(refresh);
    // `style`: a popper places its menu after mounting it. `aria-hidden`: a tab goes out of sight with what is open in it.
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-state", "role", "style", "aria-hidden"],
    });
    window.addEventListener("resize", refresh);
    const unlisten = listenForNativeSurfaceOverlayIntent((open) => {
      if (open) latest.current();
      setCovered(open || measure());
    });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", refresh);
      unlisten();
    };
  }, [enabled, hostRef]);
  return covered;
}
