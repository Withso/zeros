import { describe, expect, it, vi } from "vitest";
import {
  REGION_CAPTURE_RETRIES,
  REGION_CAPTURE_TIMEOUT_MS,
  capturePickerSelection,
  captureRegionShot,
  reusePickerScreenshots,
} from "../picker-capture";
import type { SelectedElement } from "../use-iframe-webview";

const element = (x = 0): SelectedElement => ({
  selector: "div", tag: "div", rect: { x, y: 0, width: 100, height: 100 },
  click: { x, y: 0 }, altKey: false, hasShadowRoot: false, href: "https://example.test/",
});

describe("picker capture budgets", () => {
  it("shares native captures while charging every retained screenshot", async () => {
    const capture = vi.fn(async () => "x".repeat(1024 * 1024));
    const result = await capturePickerSelection(Array.from({ length: 32 }, () => element()), capture, () => true);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(result.reduce((sum, value) => sum + (value.screenshot?.length ?? 0), 0)).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(result).toHaveLength(32);
  });

  it("starts at most eight unique captures and preserves every selection", async () => {
    const capture = vi.fn(async () => "image");
    const result = await capturePickerSelection(Array.from({ length: 32 }, (_, i) => element(i)), capture, () => true);
    expect(capture).toHaveBeenCalledTimes(8);
    expect(result).toHaveLength(32);
  });

  it("drops results and starts no more work after the selection is superseded", async () => {
    let active = true;
    const capture = vi.fn(async () => { active = false; return "image"; });
    expect(await capturePickerSelection([element(), element(1)], capture, () => active)).toEqual([]);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("keeps screenshots already taken and never captures a vanished element", async () => {
    const capture = vi.fn(async () => "fresh");
    const result = await capturePickerSelection(
      [{ ...element(), screenshot: "kept" }, { ...element(1), missing: true }, element(2)],
      capture,
      () => true,
    );
    expect(result.map((value) => value.screenshot)).toEqual(["kept", undefined, "fresh"]);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(element(2).rect);
  });
});

describe("pick list screenshot reuse", () => {
  it("reuses a thumbnail only for the same selector at the same rect", () => {
    const previous = [{ ...element(), screenshot: "a" }, { ...element(5), selector: "form", screenshot: "b" }];
    const next = reusePickerScreenshots(previous, [
      { ...element(5), selector: "form", colorIndex: 1 },
      { ...element(), colorIndex: 0 },
      { ...element(9), colorIndex: 2 },
      { ...element(), selector: "section", colorIndex: 3 },
    ]);
    expect(next.map((value) => value.screenshot)).toEqual(["b", "a", undefined, undefined]);
    expect(next.map((value) => value.colorIndex)).toEqual([1, 0, 2, 3]);
  });

  it("keeps the thumbnail of a part that only stands elsewhere now, and not for another part that reads the same", () => {
    const buy = { ...element(), selector: "li:nth-of-type(1) > button", text: "Buy", colorIndex: 0, screenshot: "a" };
    const moved = { ...buy, screenshot: undefined, selector: "li:nth-of-type(2) > button", rect: { ...buy.rect, y: buy.rect.y + 40 } };
    const shots = (part: typeof moved, found: boolean) => reusePickerScreenshots([buy], [part], found).map((value) => value.screenshot);
    expect([shots(moved, true), shots(moved, false)]).toEqual([["a"], [undefined]]);
    expect(shots({ ...moved, rect: { ...moved.rect, width: moved.rect.width + 1 } }, true)).toEqual([undefined]);
    expect(shots({ ...moved, text: "Sold" }, true)).toEqual([undefined]);
  });

  it("keeps none of another mark, though it stands in the same place and reads the same", () => {
    const part = { ...element(), text: "Edit", mark: 1 }, shots = (mark: number, found: boolean) => reusePickerScreenshots([{ ...part, screenshot: "a" }], [{ ...part, mark }], found)[0].screenshot;
    expect([shots(1, true), shots(1, false), shots(2, true), shots(2, false)]).toEqual(["a", "a", undefined, undefined]);
  });

  it("keeps none where two parts read the same, or where another part stands now", () => {
    const row = (n: number, text: string, colorIndex: number, screenshot?: string) =>
      ({ ...element(), selector: `li:nth-of-type(${n})`, rect: { x: 0, y: n * 40, width: 100, height: 40 }, text, colorIndex, screenshot });
    const shots = (before: SelectedElement[], ...now: SelectedElement[]) => reusePickerScreenshots(before, now, true).map((value) => value.screenshot);
    expect(shots([row(1, "Buy", 0, "a"), row(2, "Buy", 0, "b")], row(2, "Buy", 0), row(3, "Buy", 0))).toEqual([undefined, undefined]);
    // The one that has no picture yet counts as well.
    expect(shots([row(1, "Buy", 0), row(2, "Buy", 0, "b")], row(3, "Buy", 0), row(4, "Buy", 0))).toEqual([undefined, undefined]);
    expect(shots([row(1, "Rye", 0, "a"), row(2, "Oat", 1, "b")], row(2, "Rye", 0), row(1, "Oat", 1))).toEqual(["a", "b"]);
    expect(shots([row(1, "Rye", 0, "a")], row(1, "Oat", 0))).toEqual([undefined]);
  });
});

describe("region capture retries", () => {
  const noWait = async () => {};

  it("tries a busy or over-budget capture again", async () => {
    const shoot = vi
      .fn()
      .mockResolvedValueOnce({ error: "capture already in progress" })
      .mockResolvedValueOnce({ error: "capture pixel budget exceeded" })
      .mockResolvedValueOnce({ dataUrl: "data:image/png;base64,AA", box: 1 });
    const shot = await captureRegionShot(shoot, () => true, noWait);
    expect(shot).toEqual({ dataUrl: "data:image/png;base64,AA", box: 1 });
    expect(shoot).toHaveBeenCalledTimes(3);
  });

  it("gives up after its retries, on other errors, and once the page changed", async () => {
    const busy = vi.fn(async () => ({ error: "capture budget exceeded" }));
    expect(await captureRegionShot(busy, () => true, noWait)).toEqual({ error: "capture budget exceeded" });
    expect(busy).toHaveBeenCalledTimes(REGION_CAPTURE_RETRIES + 1);
    const gone = vi.fn(async () => ({ error: "browser frame not visible" }));
    await captureRegionShot(gone, () => true, noWait);
    expect(gone).toHaveBeenCalledTimes(1);
    // Main's own deadline passed: another try would hang the same way.
    for (const error of ["capture timed out", "capture unavailable"]) {
      const hung = vi.fn(async () => ({ error }));
      expect(await captureRegionShot(hung, () => true, noWait)).toEqual({ error });
      expect(hung).toHaveBeenCalledTimes(1);
    }
    const stale = vi.fn(async () => ({ error: "capture already in progress" }));
    await captureRegionShot(stale, () => false, noWait);
    expect(stale).toHaveBeenCalledTimes(1);
  });

  it("ends a capture that never answers", async () => {
    vi.useFakeTimers();
    try {
      const shot = captureRegionShot(() => new Promise<never>(() => {}), () => true, noWait);
      await vi.advanceTimersByTimeAsync(REGION_CAPTURE_TIMEOUT_MS);
      expect(await shot).toEqual({ error: "capture timed out" });
    } finally {
      vi.useRealTimers();
    }
  });
});
