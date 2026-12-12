// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANNOTATE_PICK_COLORS } from "../../../../../shared/annotate-colors";
import { ANNOTATE_NOTE_ITEMS_MAX } from "../annotate-model";
import { ANNOTATE_MARKS_MAX, type AnnotateMark } from "../annotate-region";
import {
  ANNOTATE_DRAW_COLOR_INDEX,
  ANNOTATE_REGION_MEDIA_MAX,
  ANNOTATE_REGION_PICTURE_MAX,
  addRegionMark,
  annotateRegionPicture,
  forgetRegionMedia,
  regionMedia,
  resetRegionMediaForTesting,
  setRegionCapturing,
  setRegionSnapshot,
  undoRegionMark,
} from "../annotate-region-media";

const SHOT = "data:image/png;base64,AAAA";
const BOX = { x: 0, y: 0, width: 50, height: 25 };
const rect = (x: number): AnnotateMark => ({ kind: "rect", x, y: 1, width: 10, height: 10 });

interface FakeContext {
  strokeStyle: string;
  lineWidth: number;
  transform: number[];
  strokes: string[];
}

let context: FakeContext;

beforeEach(() => {
  resetRegionMediaForTesting();
  context = { strokeStyle: "", lineWidth: 0, transform: [], strokes: [] };
  vi.stubGlobal(
    "Path2D",
    class {
      constructor(readonly d: string) {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        set strokeStyle(value: string) {
          context.strokeStyle = value;
        },
        set lineWidth(value: number) {
          context.lineWidth = value;
        },
        lineCap: "",
        lineJoin: "",
        drawImage: () => {},
        setTransform: (...values: number[]) => {
          context.transform = values;
        },
        stroke: (path: { d: string }) => context.strokes.push(path.d),
      }) as never,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,DRAWN");
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(100);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(50);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("region media", () => {
  it("counts a screenshot as taken once it is in", async () => {
    setRegionCapturing("r1", true);
    expect(regionMedia("r1")?.capturing).toBe(true);
    await setRegionSnapshot("r1", SHOT, BOX);
    expect(regionMedia("r1")).toMatchObject({ snapshot: SHOT, box: BOX, capturing: false });
  });

  it("keeps a region deleted while its screenshot was taken gone", async () => {
    setRegionCapturing("r1", true);
    const taking = setRegionSnapshot("r1", SHOT, BOX);
    forgetRegionMedia("r1");
    await taking;
    expect(regionMedia("r1")).toBeUndefined();
  });

  it("undoes marks last first, per region", () => {
    setRegionCapturing("a", false);
    setRegionCapturing("b", false);
    addRegionMark("a", rect(1));
    addRegionMark("b", rect(2));
    addRegionMark("a", rect(3));
    expect(undoRegionMark("a")).toBe(true);
    expect(regionMedia("a")?.marks).toEqual([rect(1)]);
    expect(regionMedia("b")?.marks).toEqual([rect(2)]);
    expect(undoRegionMark("a")).toBe(true);
    expect(undoRegionMark("a")).toBe(false);
    expect(undoRegionMark("missing")).toBe(false);
  });

  it("bounds marks per region and regions kept", () => {
    for (let index = 0; index < ANNOTATE_MARKS_MAX + 5; index += 1) addRegionMark("a", rect(index));
    expect(regionMedia("a")?.marks).toHaveLength(ANNOTATE_MARKS_MAX);
    for (let index = 0; index < ANNOTATE_REGION_MEDIA_MAX; index += 1) {
      setRegionCapturing(`r${index}`, true);
    }
    expect(regionMedia("a")).toBeUndefined();
    expect(regionMedia("r0")).toBeDefined();
  });

  it("keeps as many region pictures as a note holds items", async () => {
    expect(ANNOTATE_REGION_MEDIA_MAX).toBe(ANNOTATE_NOTE_ITEMS_MAX);
    for (let index = 0; index < ANNOTATE_NOTE_ITEMS_MAX; index += 1) {
      setRegionCapturing(`r${index}`, true);
      await setRegionSnapshot(`r${index}`, SHOT, BOX);
    }
    for (let index = 0; index < ANNOTATE_NOTE_ITEMS_MAX; index += 1) {
      expect(regionMedia(`r${index}`)?.snapshot).toBe(SHOT);
    }
    // One more lets go of the least recently used only.
    setRegionCapturing(`r${ANNOTATE_NOTE_ITEMS_MAX}`, true);
    expect(regionMedia("r0")).toBeUndefined();
    expect(regionMedia("r1")?.snapshot).toBe(SHOT);
    expect(regionMedia(`r${ANNOTATE_NOTE_ITEMS_MAX}`)).toBeDefined();
  });

  it("does not bring back a region forgotten while its screenshot was taken", () => {
    setRegionCapturing("r1", true);
    forgetRegionMedia("r1");
    setRegionCapturing("r1", false);
    expect(regionMedia("r1")).toBeUndefined();
  });

  it("sends a drawn picture whose PNG outgrows the budget as a JPEG", async () => {
    const big = `data:image/png;base64,${"A".repeat(ANNOTATE_REGION_PICTURE_MAX)}`;
    vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockImplementation((type?: string) =>
      type === "image/jpeg" ? "data:image/jpeg;base64,SMALL" : big,
    );
    setRegionCapturing("r1", true);
    await setRegionSnapshot("r1", SHOT, BOX);
    addRegionMark("r1", rect(4));
    expect(annotateRegionPicture("r1")).toBe("data:image/jpeg;base64,SMALL");
  });

  it("steps the JPEG down until a drawn picture fits the budget", async () => {
    const big = `data:image/png;base64,${"A".repeat(ANNOTATE_REGION_PICTURE_MAX)}`;
    vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockImplementation(
      (type?: string, quality?: unknown) =>
        type === "image/jpeg" && typeof quality === "number" && quality <= 0.7
          ? "data:image/jpeg;base64,SMALL"
          : big,
    );
    setRegionCapturing("r1", true);
    await setRegionSnapshot("r1", SHOT, BOX);
    addRegionMark("r1", rect(4));
    expect(annotateRegionPicture("r1")).toBe("data:image/jpeg;base64,SMALL");
  });

  it("sends the screenshot alone when no drawn picture fits the budget", async () => {
    const big = `data:image/png;base64,${"A".repeat(ANNOTATE_REGION_PICTURE_MAX)}`;
    vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockImplementation(() => big);
    setRegionCapturing("r1", true);
    await setRegionSnapshot("r1", SHOT, BOX);
    addRegionMark("r1", rect(4));
    expect(annotateRegionPicture("r1")).toBe(SHOT);
  });

  it("sends the screenshot alone without drawings, and none without a screenshot", async () => {
    setRegionCapturing("r1", true);
    expect(annotateRegionPicture("r1")).toBeUndefined();
    await setRegionSnapshot("r1", SHOT, BOX);
    expect(annotateRegionPicture("r1")).toBe(SHOT);
  });

  it("draws the marks in red onto the screenshot at its pixel scale", async () => {
    setRegionCapturing("r1", true);
    await setRegionSnapshot("r1", SHOT, BOX);
    addRegionMark("r1", rect(4));
    expect(annotateRegionPicture("r1")).toBe("data:image/png;base64,DRAWN");
    expect(context.strokeStyle).toBe(ANNOTATE_PICK_COLORS[ANNOTATE_DRAW_COLOR_INDEX]);
    expect(context.transform).toEqual([2, 0, 0, 2, -0, -0]);
    expect(context.strokes).toEqual(["M4 1 H14 V11 H4 Z"]);
    // The same marks reuse the picture.
    annotateRegionPicture("r1");
    expect(context.strokes).toHaveLength(1);
  });
});
