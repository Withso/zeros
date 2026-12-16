import { describe, expect, it } from "vitest";

import { designSystemAssetKind, designSystemAssetPaths, designSystemSvgSize } from "../design-system-assets-view";

const ROOT = "North One - Design/design-system";

describe("designSystemAssetPaths", () => {
  it("lists files under assets/ at any depth, in name order, without dot files or other folders", () => {
    expect(designSystemAssetPaths([
      `${ROOT}/tokens.json`,
      `${ROOT}/assets/logo.svg`,
      `${ROOT}/assets/.DS_Store`,
      `${ROOT}/assets/icons/check.svg`,
      `${ROOT}/assets/app-icon.png`,
      `${ROOT}/components/Button/assets/x.png`,
      `${ROOT}-old/assets/logo.svg`,
    ], ROOT)).toEqual([`${ROOT}/assets/app-icon.png`, `${ROOT}/assets/icons/check.svg`, `${ROOT}/assets/logo.svg`]);
  });
});

describe("designSystemAssetKind", () => {
  it("names fonts and otherwise uses the extension", () => {
    expect(designSystemAssetKind("Inter-Variable.woff2")).toBe("Font");
    expect(designSystemAssetKind("logo.svg")).toBe("SVG");
    expect(designSystemAssetKind("LICENSE")).toBe("File");
  });
});

describe("designSystemSvgSize", () => {
  it("reads the root svg's width and height, else its viewBox", () => {
    expect(designSystemSvgSize('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64px"><path stroke-width="2"/></svg>')).toBe("64 × 64");
    expect(designSystemSvgSize("<?xml version='1.0'?><svg viewBox='0 0 160 40'></svg>")).toBe("160 × 40");
    expect(designSystemSvgSize('<svg width="100%" height="100%" viewBox="0,0,24,24"></svg>')).toBe("24 × 24");
  });

  it("says nothing it cannot read", () => {
    expect(designSystemSvgSize('<svg width="1em" height="1em"></svg>')).toBeNull();
    expect(designSystemSvgSize("not an svg")).toBeNull();
  });

  it("stays linear on a root that never closes", () => {
    const started = performance.now();
    expect(designSystemSvgSize("<svg ".repeat(16_000))).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });
});
