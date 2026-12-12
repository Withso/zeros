// The macOS window buttons are drawn in screen points (trafficLightPosition in
// electron/main.ts) and end near x 71. Chrome next to them reserves 80px, but
// in CSS pixels: zoomed out, that reserve shrinks on screen and the sidebar
// toggle slides under the buttons. Publish a reserve that stays 80 points.
// The title bar's height is published the same way: its buttons are centred
// in it, so only a band that stays 38 points keeps them level with the lights.

const RESERVE_PX = 80;
const TITLE_BAR_PX = 38;
/** The title bar's tallest control (the sidebar toggle, h-7). */
const TITLE_BAR_MIN_PX = 28;

/** outerWidth is in screen points and innerWidth in CSS pixels, so their ratio
 *  is the page zoom in a frameless window. A docked DevTools panel only makes
 *  the ratio larger. Returns 1 when either measurement is unusable. */
function pageZoom(outerWidth: number, innerWidth: number): number {
  if (!(outerWidth > 0) || !(innerWidth > 0)) return 1;
  return outerWidth / innerWidth;
}

/** A larger zoom ratio never shrinks the reserve, so DevTools cannot either. */
export function trafficLightReservePx(outerWidth: number, innerWidth: number): number {
  const zoom = pageZoom(outerWidth, innerWidth);
  return zoom < 1 ? Math.round(RESERVE_PX / zoom) : RESERVE_PX;
}

/** Far enough in, 38 points is shorter than the toggle; the band then stops
 *  shrinking so the buttons stay inside it. */
export function titleBarHeightPx(outerWidth: number, innerWidth: number): number {
  const zoom = pageZoom(outerWidth, innerWidth);
  return Math.max(TITLE_BAR_MIN_PX, Math.round(TITLE_BAR_PX / zoom));
}

export function installTrafficLightReserve(win: Window = window): () => void {
  const root = win.document.documentElement;
  const update = () => {
    root.style.setProperty("--traffic-light-reserve", `${trafficLightReservePx(win.outerWidth, win.innerWidth)}px`);
    root.style.setProperty("--title-bar-height", `${titleBarHeightPx(win.outerWidth, win.innerWidth)}px`);
  };
  update();
  // Page zoom changes the CSS viewport, which fires resize.
  win.addEventListener("resize", update);
  return () => win.removeEventListener("resize", update);
}
