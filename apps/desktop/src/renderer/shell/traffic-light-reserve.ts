// The macOS window buttons are drawn in screen points (trafficLightPosition in
// electron/main.ts) and end near x 71. Chrome next to them reserves 80px, but
// in CSS pixels: zoomed out, that reserve shrinks on screen and the sidebar
// toggle slides under the buttons. Publish a reserve that stays 80 points.

const RESERVE_PX = 80;

/** outerWidth is in screen points and innerWidth in CSS pixels, so their ratio
 *  is the page zoom in a frameless window. A docked DevTools panel only makes
 *  the ratio larger, so it can never shrink the reserve. */
export function trafficLightReservePx(outerWidth: number, innerWidth: number): number {
  if (!(outerWidth > 0) || !(innerWidth > 0)) return RESERVE_PX;
  const zoom = outerWidth / innerWidth;
  return zoom < 1 ? Math.round(RESERVE_PX / zoom) : RESERVE_PX;
}

export function installTrafficLightReserve(win: Window = window): () => void {
  const root = win.document.documentElement;
  const update = () =>
    root.style.setProperty("--traffic-light-reserve", `${trafficLightReservePx(win.outerWidth, win.innerWidth)}px`);
  update();
  // Page zoom changes the CSS viewport, which fires resize.
  win.addEventListener("resize", update);
  return () => win.removeEventListener("resize", update);
}
