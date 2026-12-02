// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { installTrafficLightReserve, trafficLightReservePx } from "../traffic-light-reserve";
import { COLLAPSED_CONTROLS_RESERVE_CLS, TRAFFIC_LIGHT_RESERVE_CLS } from "../sidebar-toggle";

// macOS draws the window buttons in screen points; the reserve is CSS pixels.
// Zoomed out, 80 CSS px is narrower than the buttons and the toggle overlapped
// the green one (4/11/16 pt at one/two/three ⌘− steps on macOS).
describe("traffic-light reserve", () => {
  afterEach(() => document.documentElement.style.removeProperty("--traffic-light-reserve"));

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

  it("publishes the reserve and the classes read it", () => {
    Object.defineProperty(window, "outerWidth", { configurable: true, value: 1000 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    const dispose = installTrafficLightReserve(window);
    expect(document.documentElement.style.getPropertyValue("--traffic-light-reserve")).toBe("96px");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    window.dispatchEvent(new Event("resize"));
    expect(document.documentElement.style.getPropertyValue("--traffic-light-reserve")).toBe("80px");
    dispose();
    expect(TRAFFIC_LIGHT_RESERVE_CLS).toContain("--traffic-light-reserve");
    expect(COLLAPSED_CONTROLS_RESERVE_CLS).toContain("--traffic-light-reserve");
  });
});
