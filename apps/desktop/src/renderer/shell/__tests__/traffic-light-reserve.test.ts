// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { installTrafficLightReserve, titleBarHeightPx, trafficLightReservePx } from "../traffic-light-reserve";
import { TRAFFIC_LIGHT_RESERVE_CLS } from "../sidebar-toggle";

// macOS draws the window buttons in screen points; the reserve is CSS pixels.
// Zoomed out, 80 CSS px is narrower than the buttons and the toggle overlapped
// the green one (4/11/16 pt at one/two/three ⌘− steps on macOS).
describe("traffic-light reserve", () => {
  afterEach(() => {
    document.documentElement.style.removeProperty("--traffic-light-reserve");
    document.documentElement.style.removeProperty("--title-bar-height");
  });

  it("keeps 80 screen points when zoomed out", () => {
    expect(trafficLightReservePx(1000, 1000)).toBe(80);
    expect(trafficLightReservePx(1000, 1200)).toBe(96); // zoom 0.833
    expect(trafficLightReservePx(1000, 1440)).toBe(115); // zoom 0.694
  });

  it("never shrinks below 80 CSS px when zoomed in or measured oddly", () => {
    expect(trafficLightReservePx(1200, 1000)).toBe(80);
    expect(trafficLightReservePx(0, 1000)).toBe(80);
    expect(trafficLightReservePx(1000, 0)).toBe(80);
  });

  // The lights sit at a fixed y in points. A 38 CSS px band put the toggle
  // ~4pt below them at 120% and ~3pt above them at 83%.
  it("keeps the title bar 38 screen points tall at every zoom", () => {
    expect(titleBarHeightPx(1000, 1000)).toBe(38);
    expect(titleBarHeightPx(1200, 1000)).toBe(32); // zoom 1.2
    expect(titleBarHeightPx(1000, 1200)).toBe(46); // zoom 0.833
    expect(titleBarHeightPx(1000, 1440)).toBe(55); // zoom 0.694
  });

  it("keeps the title bar tall enough for its 28px buttons when zoomed far in", () => {
    expect(titleBarHeightPx(1440, 1000)).toBe(28); // zoom 1.44
    expect(titleBarHeightPx(3000, 1000)).toBe(28);
    expect(titleBarHeightPx(0, 1000)).toBe(38);
    expect(titleBarHeightPx(1000, 0)).toBe(38);
  });

  it("publishes the reserve and title bar height on zoom", () => {
    Object.defineProperty(window, "outerWidth", { configurable: true, value: 1000 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    const dispose = installTrafficLightReserve(window);
    expect(document.documentElement.style.getPropertyValue("--traffic-light-reserve")).toBe("96px");
    expect(document.documentElement.style.getPropertyValue("--title-bar-height")).toBe("46px");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    window.dispatchEvent(new Event("resize"));
    expect(document.documentElement.style.getPropertyValue("--traffic-light-reserve")).toBe("80px");
    expect(document.documentElement.style.getPropertyValue("--title-bar-height")).toBe("38px");
    dispose();
    expect(TRAFFIC_LIGHT_RESERVE_CLS).toContain("--traffic-light-reserve");
  });
});
