import { DESIGN_FRAME_COORDINATE_LIMIT, DESIGN_FRAME_MAX_SIZE } from "@zeros/design-core";

import type { DesignFrameGeometryWire } from "../../platform/git";
import type { DesignLayoutAxis } from "./design-layout-values";

export interface DesignPlacedFrame { readonly file: string; readonly geometry: DesignFrameGeometryWire }

/** What several selected frames can do together. `to` gives all of them one
 * value, `by` changes each one's own. */
export type DesignFramesChange =
  | { type: "align"; axis: DesignLayoutAxis; value: "start" | "center" | "end" }
  | { type: "distribute"; axis: DesignLayoutAxis }
  | ({ type: "gap" | "size"; axis: DesignLayoutAxis } & ({ to: number } | { by: number }));

const SIDES = { x: ["x", "w"], y: ["y", "h"] } as const;
const startOf = ({ geometry }: DesignPlacedFrame, axis: DesignLayoutAxis) => geometry[SIDES[axis][0]];
const sizeOf = ({ geometry }: DesignPlacedFrame, axis: DesignLayoutAxis) => geometry[SIDES[axis][1]];
const endOf = (frame: DesignPlacedFrame, axis: DesignLayoutAxis) => startOf(frame, axis) + sizeOf(frame, axis);

const inOrder = (frames: readonly DesignPlacedFrame[], axis: DesignLayoutAxis): DesignPlacedFrame[] =>
  [...frames].sort((a, b) => startOf(a, axis) - startOf(b, axis) || endOf(a, axis) - endOf(b, axis));
const gapsOf = (ordered: readonly DesignPlacedFrame[], axis: DesignLayoutAxis): number[] =>
  ordered.slice(1).map((frame, index) => Math.round(startOf(frame, axis) - endOf(ordered[index]!, axis)));

/** The row or column these frames stand in, with the room between them, or
 * null where one overlaps the next in both directions. */
export function designFramesRow(frames: readonly DesignPlacedFrame[]): { axis: DesignLayoutAxis; gaps: number[] } | null {
  if (frames.length < 2) return null;
  for (const axis of ["x", "y"] as const) {
    const gaps = gapsOf(inOrder(frames, axis), axis);
    if (gaps.every((gap) => gap >= 0)) return { axis, gaps };
  }
  return null;
}

/** The one value all of them have, or null. */
export const designSharedValue = (values: readonly number[]): number | null =>
  values.length > 0 && values.every((value) => value === values[0]) ? values[0]! : null;

const valueAfter = (change: { to: number } | { by: number }, now: number) => "to" in change ? change.to : now + change.by;
const place = (value: number) => Math.round(Math.max(-DESIGN_FRAME_COORDINATE_LIMIT, Math.min(value, DESIGN_FRAME_COORDINATE_LIMIT)));
const size = (value: number) => Math.round(Math.max(1, Math.min(value, DESIGN_FRAME_MAX_SIZE)));

/** Where the frames are after a change, only those it changes. */
export function designFramesAfter(frames: readonly DesignPlacedFrame[], change: DesignFramesChange): DesignPlacedFrame[] {
  if (!frames.length) return [];
  const { axis } = change, [start, length] = SIDES[axis], ordered = inOrder(frames, axis);
  const from = startOf(ordered[0]!, axis), to = Math.max(...frames.map((frame) => endOf(frame, axis)));
  const after = new Map(frames.map((frame) => [frame.file, { ...frame.geometry }]));
  /** One after the other, each at its own size. */
  const line = (gapBefore: (index: number) => number) => {
    let at = from;
    ordered.forEach(({ file }, index) => {
      const geometry = after.get(file)!;
      if (index) at += gapBefore(index - 1);
      geometry[start] = place(at);
      at += geometry[length];
    });
  };
  if (change.type === "align") {
    const share = { start: 0, center: 0.5, end: 1 }[change.value];
    for (const geometry of after.values()) geometry[start] = place(from + (to - from - geometry[length]) * share);
  } else if (change.type === "distribute") {
    const free = to - from - ordered.reduce((sum, frame) => sum + sizeOf(frame, axis), 0);
    if (ordered.length > 2) line(() => free / (ordered.length - 1));
  } else if (change.type === "gap") {
    const gaps = gapsOf(ordered, axis);
    line((index) => Math.max(0, valueAfter(change, gaps[index]!)));
  } else {
    const row = designFramesRow(frames);
    for (const geometry of after.values()) geometry[length] = size(valueAfter(change, geometry[length]));
    // In a row the room between them stays.
    if (row?.axis === axis) line((index) => row.gaps[index]!);
  }
  return frames.flatMap(({ file, geometry }) => {
    const next = after.get(file)!;
    return next[start] === geometry[start] && next[length] === geometry[length] ? [] : [{ file, geometry: next }];
  });
}
