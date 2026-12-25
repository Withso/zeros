// PURPOSE: An arrow key on a layer in a row, a column or a grid changes its
// place in that order, and the layers around it make room. A free layer moves
// by pixels instead, which is the canvas's own nudge.

import type { DesignOperation } from "@zeros/design-core";
import type {
  DesignRuntimeNodeDetails,
  DesignRuntimeNodeGeometry,
  DesignRuntimeNodeMove,
  DesignRuntimeTreeNode,
} from "@zeros/protocol/design-runtime";

import { designFrameRuntime } from "../../platform/bridge/design-frame-runtime";
import type { DesignCanvasFrameWire } from "../../platform/git";
import { canMoveDesignLayersIn } from "./design-frame-insertion";
import { designGridSlotStyles } from "./design-layout-drag";
import { designLayoutMode } from "./design-layout-values";
import { designBackgroundWork } from "./state/design-background-work";
import { applyDesignEditCached, prepareDesignMovementFrame } from "./state/design-workspace-cache";
import { captureDesignPageOwner, designWorkspaceView, isCurrentDesignPageOwner } from "./state/design-workspace-ui";

export type DesignOrderKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";
export interface DesignOrderMove extends DesignRuntimeNodeMove { styles: Record<string, string> }

const inFlow = (node: DesignRuntimeNodeDetails) => !["absolute", "fixed"].includes(node.styles.position ?? "");
const rankOf = (node: DesignRuntimeNodeDetails) => node.styles.order || "0";

/** The layers stand in the order of one row, column or grid, whose layers can
 * change places. */
export function designLayersAreOrdered(nodes: readonly DesignRuntimeNodeDetails[], tree: readonly DesignRuntimeTreeNode[]): boolean {
  const parentId = nodes[0]?.layout?.parentId;
  if (!parentId || !nodes.every((node) => !node.shadow && inFlow(node) && node.layout?.parentId === parentId &&
    designLayoutMode(node.layout.parentDisplay ?? "") !== "none")) return false;
  const pending = [...tree];
  for (let parent = pending.pop(); parent; parent = pending.pop()) {
    if (parent.oid === parentId) return canMoveDesignLayersIn(parent);
    pending.push(...parent.children);
  }
  return false;
}

/** What one press changes, in the order to apply it; nothing at an end, or
 * across a row or column that has only the one line. */
export function designOrderMoves(
  nodeIds: readonly string[],
  /** In document order. */
  targets: readonly DesignRuntimeNodeDetails[],
  key: DesignOrderKey,
): DesignOrderMove[] {
  const parentId = targets.find(({ oid }) => oid === nodeIds[0])?.layout?.parentId;
  const parent = targets.find(({ oid }) => oid === parentId);
  if (!parent) return [];
  const { styles } = parent, flow = designLayoutMode(styles.display ?? "");
  if (flow === "none") return [];
  const siblings = targets.filter((target) => target.layout?.parentId === parentId);
  const line = siblings.filter((target) => target.visible && inFlow(target)).sort((a, b) => Number(rankOf(a)) - Number(rankOf(b)));
  const chosen = new Set(nodeIds);
  const direction = flow === "flex" ? styles.flexDirection ?? "" : "";
  // A grid fills its rows, unless each layer stands below the one before.
  const column = flow === "flex" ? direction.startsWith("column") : !line.some((node, index) => index > 0 && sideBySide(line[index - 1]!, node));
  const forward = key === "ArrowRight" || key === "ArrowDown", vertical = key === "ArrowUp" || key === "ArrowDown";
  /** Whom each layer passed. It takes the place beside that one. */
  const passed = new Map<DesignRuntimeNodeDetails, DesignRuntimeNodeDetails>();
  let later: boolean;
  if (vertical === column) {
    later = forward !== (direction.endsWith("reverse") !== (!column && styles.direction === "rtl"));
    const step = later ? 1 : -1;
    // From the side they move to, so that a whole group keeps together.
    for (let index = later ? line.length - 2 : 1; index >= 0 && index < line.length; index -= step) {
      const node = line[index]!, other = line[index + step]!;
      if (!chosen.has(node.oid) || chosen.has(other.oid)) continue;
      [line[index], line[index + step]] = [other, node];
      passed.set(node, other);
    }
  } else {
    if (chosen.size > 1 || (flow === "flex" && ["", "nowrap"].includes(styles.flexWrap ?? ""))) return [];
    const from = line.findIndex(({ oid }) => chosen.has(oid)), node = line[from];
    const to = node ? nearestAcross(node, line, vertical, forward) : -1;
    if (!node || to < 0) return [];
    later = to > from;
    passed.set(node, line[to]!);
    line.splice(from, 1);
    line.splice(to, 0, node);
  }
  const moves: DesignOrderMove[] = [], order = siblings.map(({ oid }) => oid);
  for (const node of later ? line : [...line].reverse()) {
    const other = passed.get(node);
    if (!other) continue;
    const beside = line[line.indexOf(node) - (later ? 1 : -1)]!;
    order.splice(order.indexOf(node.oid), 1);
    const at = order.indexOf(passed.has(beside) ? beside.oid : other.oid) + (later ? 1 : 0);
    moves.push({ nodeId: node.oid, parentId: parent.oid, beforeId: order[at] ?? null, styles: {
      ...(rankOf(other) !== rankOf(node) ? { order: rankOf(other) } : {}),
      ...(flow === "grid" ? placedStyles(node) : {}),
    } });
    order.splice(at, 0, node.oid);
  }
  return moves;
}

/** A layer set on a line of the grid by number leaves it: only then does the
 * order say where it stands. */
function placedStyles(node: DesignRuntimeNodeDetails): Record<string, string> {
  return Object.fromEntries(Object.entries(designGridSlotStyles(node)).filter(([property]) => {
    const axis = property === "grid-column" ? "gridColumn" : "gridRow";
    return [node.styles[`${axis}Start`], node.styles[`${axis}End`]].some((edge) => /^-?\d+$/.test(edge?.trim() ?? ""));
  }));
}

function sideBySide(one: DesignRuntimeNodeDetails, other: DesignRuntimeNodeDetails): boolean {
  return one.rect.y < other.rect.y + other.rect.height && other.rect.y < one.rect.y + one.rect.height;
}

/** The place in the next line that way, of the layer most in line with this one. */
function nearestAcross(node: DesignRuntimeNodeDetails, line: readonly DesignRuntimeNodeDetails[], vertical: boolean, forward: boolean): number {
  const at = ({ rect }: DesignRuntimeNodeDetails) => {
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    return vertical ? { along: x, across: y } : { along: y, across: x };
  };
  const from = at(node), half = (vertical ? node.rect.height : node.rect.width) / 2;
  let best = -1, bestAcross = Infinity, bestAlong = Infinity;
  line.forEach((other, index) => {
    const place = at(other), across = (place.across - from.across) * (forward ? 1 : -1), along = Math.abs(place.along - from.along);
    if (other === node || across < half) return;
    // Layers of one line differ in height, so their middles do a little too.
    if (across < bestAcross - half || (across < bestAcross + half && along < bestAlong)) {
      best = index;
      bestAcross = across;
      bestAlong = along;
    }
  });
  return best;
}

export interface DesignOrderKeys {
  /** A held key waits for the step before it, so that nothing moves on once
   * it is let go. */
  step(key: DesignOrderKey, held?: boolean): void;
  finish(): Promise<void>;
  cancel(): Promise<void>;
}

/** One held key, or one press: shown at once, saved as one step to undo. */
export function startDesignOrderKeys(input: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  nodeIds: readonly string[];
  isCurrent(): boolean;
  paint(geometries: readonly DesignRuntimeNodeGeometry[]): void;
  failed(error: unknown): void;
}): DesignOrderKeys {
  const { workspaceId, nodeIds } = input;
  const owner = captureDesignPageOwner(workspaceId), theme = designWorkspaceView(workspaceId).activeTheme;
  const resume = designBackgroundWork.pause();
  const styles = new Map<string, Record<string, string>>();
  const keys: DesignOrderKey[] = [];
  let frame = input.frame, runtime = designFrameRuntime(workspaceId, frame.file);
  let targets: DesignRuntimeNodeDetails[] = [], first = "";
  let ended = false, stopped = false, shown = false;
  const measure = async () => { targets = await runtime!.getLayoutTargets(undefined, nodeIds[0]); };
  const order = () => {
    const parentId = targets.find(({ oid }) => oid === nodeIds[0])?.layout?.parentId;
    return targets.filter((target) => target.layout?.parentId === parentId).map(({ oid }) => oid);
  };
  const isCurrent = () => !stopped && input.isCurrent() && !!runtime && designFrameRuntime(workspaceId, frame.file) === runtime &&
    runtime.sourceVersion === frame.sourceVersion && runtime.isActive?.() !== false && isCurrentDesignPageOwner(owner) &&
    designWorkspaceView(workspaceId).activeTheme === theme;
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("The layer or its page changed meanwhile. Press the key again.");
  };
  const ready = (async () => {
    frame = await prepareDesignMovementFrame(workspaceId, frame);
    runtime = designFrameRuntime(workspaceId, frame.file);
    if (!runtime?.supports("previewLayout") || !runtime.supports("getLayoutTargets")) throw new Error("Wait for the selected scene to finish loading.");
    assertCurrent();
    await measure();
    first = order().join();
  })();
  let running: Promise<void> | null = null;
  const run = () => running ??= (async () => {
    await ready;
    while (keys.length && !stopped) {
      assertCurrent();
      const moves = designOrderMoves(nodeIds, targets, keys.shift()!);
      if (!moves.length) continue;
      shown = true;
      for (const move of moves) if (Object.keys(move.styles).length) styles.set(move.nodeId, { ...styles.get(move.nodeId), ...move.styles });
      const geometries = await runtime!.previewLayout({
        updates: moves.flatMap(({ nodeId }) => styles.has(nodeId) ? [{ nodeId, styles: styles.get(nodeId)! }] : []),
        moves: moves.map(({ nodeId, parentId, beforeId }) => ({ nodeId, parentId, beforeId })),
        nodeIds: [...nodeIds], children: false,
      });
      if (stopped) return;
      input.paint(geometries);
      await measure();
    }
  })().finally(() => { running = null; });
  const restore = async () => {
    await running?.catch(() => {});
    if (!shown || !runtime || designFrameRuntime(workspaceId, frame.file) !== runtime || runtime.sourceVersion !== frame.sourceVersion) return;
    await runtime.previewLayout({ updates: [], cancelMoves: true, nodeIds: [] });
    await Promise.all([...styles.keys()].map((nodeId) => runtime!.clearPreviewStyles(nodeId)));
    if (isCurrentDesignPageOwner(owner)) input.paint(await runtime.previewLayout({ updates: [], nodeIds: [...nodeIds], children: false }));
  };
  const stop = async (error?: unknown) => {
    if (stopped) return;
    stopped = true;
    await restore().catch(() => {});
    resume();
    if (error) input.failed(error);
  };
  const save = async () => {
    await run();
    assertCurrent();
    const ids = order(), parentId = targets.find(({ oid }) => oid === nodeIds[0])?.layout?.parentId;
    if (!parentId || (ids.join() === first && !styles.size)) return stop();
    // The last one first, so that each finds the layer after it in place.
    const operations = ids.filter((id) => nodeIds.includes(id)).reverse().flatMap((nodeId): DesignOperation[] => [
      { operationId: crypto.randomUUID(), type: "node.move", nodeId, parentId, beforeId: ids[ids.indexOf(nodeId) + 1] ?? null },
      ...(styles.has(nodeId) ? [{ operationId: crypto.randomUUID(), type: "node.set-styles" as const, nodeId, styles: styles.get(nodeId)!,
        scope: "auto" as const, responsiveContext: "base" as const, stateContext: "default" as const }] : []),
    ]);
    const { x, y, width: w, height: h, z } = frame;
    await applyDesignEditCached(workspaceId, frame, {
      schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`, actor: { kind: "human", id: "desktop" },
      intent: "Change the order", createdAt: Date.now(), operations,
    }, { movementGuard: { sourceVersion: frame.sourceVersion, geometry: { x, y, w, h, z } }, isCurrent });
    stopped = true;
    resume();
  };
  return {
    step(key, held = false) {
      if (ended || stopped || (held && keys.length)) return;
      keys.push(key);
      void run().catch(stop);
    },
    async finish() {
      ended = true;
      if (!stopped) await save().catch(stop);
    },
    cancel: () => stop(),
  };
}
