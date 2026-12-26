import { describe, expect, it } from "vitest";

import { designSystemAssetKind, designSystemAssetPaths, designSystemAssetRead, designSystemAssetSettle, designSystemSvgSize } from "../design-system-assets-view";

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
    expect(designSystemSvgSize(`<svg ${'data-x="a" '.repeat(1000)}width="48" height="16" ${' x="b"'.repeat(20_000)}>`)).toBe("48 × 16");
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe("designSystemAssetRead", () => {
  const png = "data:image/png;base64,AAAA";
  it("takes a Local native thumbnail's source size, not the preview's", () => {
    expect(designSystemAssetRead("a/logo.png", { kind: "image", path: "a/logo.png", bytes: 4000, width: 256, height: 128, sourceWidth: 1024, sourceHeight: 512, fullResolution: false, dataUrl: png }))
      .toEqual({ src: png, bytes: 4000, error: null, size: "1024 × 512" });
    expect(designSystemAssetRead("a/logo.png", { kind: "image", path: "a/logo.png", bytes: 4000, width: 256, height: 128, fullResolution: false, dataUrl: png }).size).toBeNull();
  });

  it("lets the img measure a cloud or whole-file read", () => {
    const cloud = designSystemAssetRead("a/logo.png", { kind: "image", path: "a/logo.png", bytes: 4000, fullResolution: true, dataUrl: png });
    expect(cloud).toEqual({ src: png, bytes: 4000, error: null, size: undefined });
    expect(designSystemAssetRead("a/logo.png", { kind: "image", path: "a/logo.png", bytes: 4000, dataUrl: png }).size).toBeUndefined();
  });

  it("sizes an SVG from its own source, as base64 or text", () => {
    const svg = '<svg width="64" height="32"></svg>';
    expect(designSystemAssetRead("a/logo.svg", { kind: "image", path: "a/logo.svg", bytes: 34, dataUrl: `data:image/svg+xml;base64,${btoa(svg)}` }).size).toBe("64 × 32");
    expect(designSystemAssetRead("a/logo.svg", { kind: "text", path: "a/logo.svg", bytes: 34, content: svg }).size).toBe("64 × 32");
  });

  it("reads a hostile or long-rooted SVG quickly through both read shapes", () => {
    const hostile = "<svg ".repeat(16_000);
    const long = `<svg ${' x="b"'.repeat(20_000)} width="48" height="16"></svg>`;
    const started = performance.now();
    expect(designSystemAssetRead("a/bad.svg", { kind: "image", path: "a/bad.svg", bytes: hostile.length, fullResolution: true, dataUrl: `data:image/svg+xml;base64,${btoa(hostile)}` }).size).toBeNull();
    expect(designSystemAssetRead("a/bad.svg", { kind: "text", path: "a/bad.svg", bytes: hostile.length, content: hostile }).size).toBeNull();
    expect(designSystemAssetRead("a/long.svg", { kind: "image", path: "a/long.svg", bytes: long.length, fullResolution: true, dataUrl: `data:image/svg+xml;base64,${btoa(long)}` }).size).toBe("48 × 16");
    expect(designSystemAssetRead("a/long.svg", { kind: "text", path: "a/long.svg", bytes: long.length, content: long }).size).toBe("48 × 16");
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("names a refusal and keeps a font's size", () => {
    expect(designSystemAssetRead("a/big.png", { kind: "too-large", path: "a/big.png", bytes: 9e7 })).toEqual({ src: null, bytes: 9e7, error: null });
    expect(designSystemAssetRead("a/x.png", { kind: "error", path: "a/x.png", bytes: 0, error: "gone" }).error).toBe("gone");
    expect(designSystemAssetRead("a/x.png", { kind: "error", path: "a/x.png", bytes: 0, error: "file no longer exists on disk" }).error).toBe("This file no longer exists on disk.");
    expect(designSystemAssetRead("a/Inter.woff2", { kind: "binary", path: "a/Inter.woff2", bytes: 2048 })).toEqual({ src: null, bytes: 2048, error: null });
  });
});

describe("designSystemAssetSettle", () => {
  const good = { src: "data:image/png;base64,AAAA", bytes: 4, error: null, size: "1 × 1" };
  const failed = { src: null, bytes: null, error: "gone" };
  it("keeps the confirmed read when a re-read fails, and shows a first failure", () => {
    expect(designSystemAssetSettle(good, failed)).toBe(good);
    expect(designSystemAssetSettle(null, failed)).toBe(failed);
    expect(designSystemAssetSettle(failed, good)).toBe(good);
    expect(designSystemAssetSettle(good, { src: null, bytes: null, error: "" })).toBe(good);
    expect(designSystemAssetRead("a/x.png", { kind: "error", path: "a/x.png", bytes: 0, error: "" }).error).toBe("Couldn’t read this file.");
  });
});
