// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { installTrafficLightReserve } from "../traffic-light-reserve";
import { TRAFFIC_LIGHT_RESERVE_CLS } from "../sidebar-toggle";

const style = document.documentElement.style;
const sizes = () => [
  style.getPropertyValue("--title-bar-height"),
  style.getPropertyValue("--traffic-light-reserve"),
];

function resize(outer: number, inner: number) {
  vi.stubGlobal("outerWidth", outer);
  vi.stubGlobal("innerWidth", inner);
  window.dispatchEvent(new Event("resize"));
}

function install(factor: number) {
  const getZoomFactor = vi.fn(() => factor);
  const listeners = new Set<(zoom: number) => void>();
  vi.stubGlobal("__ZEROS_NATIVE__", {
    getZoomFactor,
    on(name: string, listener: (zoom: number) => void) {
      expect(name).toBe("app-zoom-changed");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const dispose = installTrafficLightReserve();
  return { dispose, getZoomFactor, zoom: (next: number) => listeners.forEach(listener => listener(next)) };
}

afterEach(() => {
  style.removeProperty("--traffic-light-reserve");
  style.removeProperty("--title-bar-height");
  vi.unstubAllGlobals();
});

it("keeps the header level when the inner and outer widths change on different frames", () => {
  const { dispose, getZoomFactor } = install(1);
  try {
    for (const [outer, inner] of [[1300, 1300], [1728, 1300], [1300, 1728]]) {
      resize(outer, inner);
      expect.soft(sizes(), `${outer} / ${inner}`).toEqual(["38px", "80px"]);
    }
    expect(getZoomFactor).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

it.each([
  [0.8, "48px", "100px"],
  [1, "38px", "80px"],
  [1.5, "28px", "80px"],
] as const)("publishes the starting sizes synchronously at zoom %s", (factor, height, reserve) => {
  const { dispose } = install(factor);
  expect(sizes()).toEqual([height, reserve]);
  dispose();
});

it("follows zoom changes until disposed and keeps them through resizes", () => {
  const { dispose, zoom } = install(1);
  zoom(1.1);
  expect(sizes()).toEqual(["35px", "80px"]);
  zoom(0.9);
  resize(1300, 850);
  expect(sizes()).toEqual(["42px", "89px"]);
  dispose();
  zoom(1);
  expect(sizes()).toEqual(["42px", "89px"]);
});

it("uses normal zoom without the native bridge", () => {
  resize(1728, 1300);
  const dispose = installTrafficLightReserve();
  expect(sizes()).toEqual(["38px", "80px"]);
  expect(TRAFFIC_LIGHT_RESERVE_CLS).toContain("--traffic-light-reserve");
  dispose();
});
