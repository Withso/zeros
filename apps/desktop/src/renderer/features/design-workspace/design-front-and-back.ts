// PURPOSE: ] brings what is selected to the front, [ sends it to the back. For
// frames that is their height on the canvas, for free layers their place among
// the layers around them.

import type { DesignRuntimeNodeDetails, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";

import { canMoveDesignLayersIn } from "./design-frame-insertion";
import type { DesignOrderMove } from "./design-order-keys";

export type DesignStackKey = "Front" | "Back";
export const isDesignStackKey = (key: string): key is DesignStackKey => key === "Front" || key === "Back";
/** Some keyboards type these two with Option. */
export const designStackShortcut = ({ key, metaKey, ctrlKey }: KeyboardEvent): DesignStackKey | null =>
  metaKey || ctrlKey ? null : key === "]" ? "Front" : key === "[" ? "Back" : null;

interface StackedFrame { file: string; x: number; y: number; width: number; height: number; z: number }

const overlap = (a: StackedFrame, b: StackedFrame) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** The new height of each frame that changes, `highest` at most. Frames that
 * cover nothing of each other keep theirs, whatever the others do. Null when
 * there is no height left. */
export function designFramesStacked(
  /** In the order the page draws them. */
  frames: readonly StackedFrame[],
  chosen: ReadonlySet<string>,
  key: DesignStackKey,
  highest: number,
): Map<string, number> | null {
  const drawn = frames.map((frame, index) => ({ frame, index })).sort((a, b) => a.frame.z - b.frame.z || a.index - b.index).map(({ frame }) => frame);
  const own = drawn.filter(({ file }) => chosen.has(file)), rest = drawn.filter(({ file }) => !chosen.has(file));
  const wanted = key === "Front" ? [...rest, ...own] : [...own, ...rest];
  if (wanted.every((frame, index) => frame === drawn[index])) return new Map();
  const heights = new Map<string, number>();
  if (key === "Back") {
    // Down as far as there is room, so that as few others as possible rise.
    for (const frame of [...own].reverse()) {
      const above = [...rest.filter((other) => overlap(frame, other)).map(({ z }) => z),
        ...own.slice(own.indexOf(frame) + 1).filter((other) => overlap(frame, other)).map((other) => heights.get(other.file) ?? other.z)];
      heights.set(frame.file, Math.max(0, Math.min(frame.z, ...above.map((z) => z - 1))));
    }
  }
  const done: StackedFrame[] = [];
  for (const frame of wanted) {
    const z = Math.max(heights.get(frame.file) ?? frame.z, ...done.filter((other) => overlap(frame, other)).map((other) =>
      // Two of one height are drawn in the order of the page, which can change:
      // only two that had one height keep it.
      (heights.get(other.file) ?? other.z) + (chosen.has(other.file) === chosen.has(frame.file) && frames.indexOf(other) < frames.indexOf(frame) ? 0 : 1)));
    if (z > highest) return null;
    heights.set(frame.file, z);
    done.push(frame);
  }
  return new Map([...heights].filter(([file, z]) => frames.find((frame) => frame.file === file)!.z !== z));
}

/** Layers placed freely in one parent, whose children can change places. */
export function designLayersStandFree(nodes: readonly DesignRuntimeNodeDetails[], tree: readonly DesignRuntimeTreeNode[]): boolean {
  const parentId = nodes[0]?.layout?.parentId;
  if (!parentId || !nodes.every((node) => !node.shadow && node.styles.position === "absolute" && node.layout?.parentId === parentId)) return false;
  const pending = [...tree];
  for (let parent = pending.pop(); parent; parent = pending.pop()) {
    if (parent.oid === parentId) return canMoveDesignLayersIn(parent);
    pending.push(...parent.children);
  }
  return false;
}

/** The layers move to the end or the start of their parent. A height of its
 * own (`z-index`) goes before that order, so they take one where they must. */
export function designStackMoves(
  nodeIds: readonly string[],
  /** The layers of one parent in document order, with the height each has.
   * Null is one that every free layer covers anyway. */
  siblings: readonly { oid: string; height: string | null }[],
  parentId: string,
  key: DesignStackKey,
): DesignOrderMove[] {
  const chosen = new Set(nodeIds), front = key === "Front";
  const own = siblings.filter(({ oid }) => chosen.has(oid)), rest = siblings.filter(({ oid }) => !chosen.has(oid));
  if (!own.length || !rest.length) return [];
  const heightOf = (height: string | null) => Number.parseInt(height ?? "", 10) || 0;
  const others = rest.flatMap(({ height }) => height === null ? [] : [heightOf(height)]);
  const edge = !others.length ? null : front ? Math.max(...others) : Math.min(...others);
  const passes = (height: string | null) => edge === null || (front ? heightOf(height) >= edge : heightOf(height) <= edge);
  const there = front ? siblings.slice(-own.length) : siblings.slice(0, own.length);
  if (own.every(({ height }) => passes(height)) && there.every(({ oid }) => chosen.has(oid))) return [];
  // The lowest first: those that now share a height keep who covers whom.
  return own.sort((a, b) => heightOf(a.height) - heightOf(b.height)).map(({ oid, height }): DesignOrderMove => ({
    nodeId: oid, parentId, beforeId: front ? null : rest[0]!.oid,
    styles: passes(height) ? {} : { "z-index": edge ? String(edge) : "auto" },
  }));
}
