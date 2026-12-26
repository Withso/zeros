import { observeAppZoom } from "../platform/runtime";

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

export function installTrafficLightReserve(win: Window = window): () => void {
  const { style } = win.document.documentElement;
  return observeAppZoom((zoom) => {
    const reserve = Math.max(RESERVE_PX, Math.round(RESERVE_PX / zoom));
    const height = Math.max(TITLE_BAR_MIN_PX, Math.round(TITLE_BAR_PX / zoom));
    style.setProperty("--traffic-light-reserve", `${reserve}px`);
    style.setProperty("--title-bar-height", `${height}px`);
  }, win);
}
