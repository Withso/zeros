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
import { designStackMoves, isDesignStackKey, type DesignStackKey } from "./design-front-and-back";
import { designLayoutMode } from "./design-layout-values";
import { designBackgroundWork } from "./state/design-background-work";
import { applyDesignEditCached, prepareDesignMovementFrame } from "./state/design-workspace-cache";
import { captureDesignPageOwner, designWorkspaceView, isCurrentDesignPageOwner } from "./state/design-workspace-ui";

export type DesignOrderKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";
export interface DesignOrderMove extends DesignRuntimeNodeMove { styles: Record<string, string> }

const inFlow = (node: DesignRuntimeNodeDetails) => !["absolute", "fixed"].includes(node.styles.position ?? "");
const rankOf = (node: DesignRuntimeNodeDetails) => node.styles.order || "0";

/** A number or a name in the file holds the layer on that line of its grid,
 * whatever its order. A selected layer brings both ends as one value. */
const isPinned = ({ styles }: DesignRuntimeNodeDetails, axis: "Column" | "Row") =>
  [...(styles[`grid${axis}`] ?? "").split("/"), styles[`grid${axis}Start`] ?? "", styles[`grid${axis}End`] ?? ""]
    .some((edge) => !/^(auto|span\b.*)?$/.test(edge.trim()));

/** The layers stand in the order of one row, column or grid, whose layers can
 * change places. */
export function designLayersAreOrdered(nodes: readonly DesignRuntimeNodeDetails[], tree: readonly DesignRuntimeTreeNode[]): boolean {
  const parentId = nodes[0]?.layout?.parentId;
  const flow = designLayoutMode(nodes[0]?.layout?.parentDisplay ?? "");
  if (!parentId || flow === "none" || !nodes.every((node) => !node.shadow && inFlow(node) && node.layout?.parentId === parentId &&
    !(flow === "grid" && isPinned(node, "Column") && isPinned(node, "Row")))) return false;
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
  const forward = key === "ArrowRight" || key === "ArrowDown", vertical = key === "ArrowUp" || key === "ArrowDown";
  const { styles } = parent, flow = designLayoutMode(styles.display ?? "");
  if (flow === "none") return [];
  const siblings = targets.filter((target) => target.layout?.parentId === parentId);
  const line = siblings.filter((target) => target.visible && inFlow(target)).sort((a, b) => Number(rankOf(a)) - Number(rankOf(b)));
  const chosen = new Set(nodeIds);
  // Order moves no layer across the lines it is held on, nor past one held there.
  const held = (node: DesignRuntimeNodeDetails) => flow === "grid" && isPinned(node, vertical ? "Row" : "Column");
  const direction = flow === "flex" ? styles.flexDirection ?? "" : "";
  // A grid fills its rows, unless each layer stands below the one before.
  const column = flow === "flex" ? direction.startsWith("column") : !line.some((node, index) => index > 0 && sideBySide(line[index - 1]!, node));
  /** Whom each layer passed. It takes the place beside that one. */
  const passed = new Map<DesignRuntimeNodeDetails, DesignRuntimeNodeDetails>();
  let later: boolean;
  // Those held in a row have an order of their own among themselves.
  const inRow = !vertical && flow === "grid" && siblings.some((node) => chosen.has(node.oid) && isPinned(node, "Row"));
  if (vertical === column && !inRow) {
    later = forward !== (direction.endsWith("reverse") !== (!column && styles.direction === "rtl"));
    const step = later ? 1 : -1;
    // From the side they move to, so that a whole group keeps together.
    for (let index = later ? line.length - 2 : 1; index >= 0 && index < line.length; index -= step) {
      const node = line[index]!, other = line[index + step]!;
      if (!chosen.has(node.oid) || chosen.has(other.oid) || held(node) || held(other)) continue;
      [line[index], line[index + step]] = [other, node];
      passed.set(node, other);
    }
  } else {
    if (chosen.size > 1 || (flow === "flex" && ["", "nowrap"].includes(styles.flexWrap ?? ""))) return [];
    const from = line.findIndex(({ oid }) => chosen.has(oid)), node = line[from];
    const others = node && inRow ? line.filter((other) => isPinned(other, "Row") && sideBySide(node, other)) : line;
    const to = node && !held(node) ? line.indexOf(nearestAcross(node, others, vertical, forward, flow === "flex", held)!) : -1;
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
    moves.push({ nodeId: node.oid, parentId: parent.oid, beforeId: order[at] ?? null,
      styles: rankOf(other) !== rankOf(node) ? { order: rankOf(other) } : {} });
    order.splice(at, 0, node.oid);
  }
  return moves;
}

function sideBySide(one: DesignRuntimeNodeDetails, other: DesignRuntimeNodeDetails, vertical = true): boolean {
  const [a, b] = [span(one, vertical), span(other, vertical)];
  return a.start < b.end - 0.5 && b.start < a.end - 0.5;
}

const span = ({ rect }: DesignRuntimeNodeDetails, vertical: boolean) =>
  vertical ? { start: rect.y, end: rect.y + rect.height } : { start: rect.x, end: rect.x + rect.width };

/** The layer most in line with this one, in the next row or column that way. */
function nearestAcross(
  node: DesignRuntimeNodeDetails, line: readonly DesignRuntimeNodeDetails[], vertical: boolean, forward: boolean,
  /** Lines that wrap never overlap. In a grid a layer can reach over two. */
  wrapped: boolean, held: (node: DesignRuntimeNodeDetails) => boolean,
): DesignRuntimeNodeDetails | undefined {
  // Layers of one line differ in height, so those beside a tall one count too.
  const own = new Set([node]);
  for (const one of own) {
    for (const other of line) if (sideBySide(one, other, vertical)) own.add(other);
    if (!wrapped) break;
  }
  const edge = (other: DesignRuntimeNodeDetails) => forward ? span(other, vertical).start : -span(other, vertical).end;
  const beyond = line.filter((other) => !own.has(other) && !held(other) && edge(other) > edge(node)).sort((a, b) => edge(a) - edge(b));
  const middle = (other: DesignRuntimeNodeDetails) => { const { start, end } = span(other, !vertical); return (start + end) / 2; };
  const away = (other: DesignRuntimeNodeDetails) => Math.abs(middle(other) - middle(node));
  return beyond.filter((other) => sideBySide(beyond[0]!, other, vertical))
    .reduce<DesignRuntimeNodeDetails | undefined>((best, other) => best && away(best) <= away(other) ? best : other, undefined);
}

/** Where the moved layers go to end up in this order, the last one first, so
 * that each finds the layer after it in its place. */
export function designPlaces(order: readonly string[], moved: ReadonlySet<string>): { nodeId: string; beforeId: string | null }[] {
  return order.map((nodeId, index) => ({ nodeId, beforeId: order[index + 1] ?? null })).filter(({ nodeId }) => moved.has(nodeId)).reverse();
}

export interface DesignOrderKeys {
  /** A held key waits for the step before it, so that nothing moves on once
   * it is let go. */
  step(key: DesignOrderKey | DesignStackKey, held?: boolean): void;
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
  const keys: (DesignOrderKey | DesignStackKey)[] = [];
  let frame = input.frame, runtime = designFrameRuntime(workspaceId, frame.file);
  let targets: DesignRuntimeNodeDetails[] = [], first = "";
  const moved = new Set<string>();
  let ended = false, stopped = false, shown = false;
  const measure = async () => { targets = await runtime!.getLayoutTargets(undefined, nodeIds[0]); };
  const order = () => {
    const parentId = targets.find(({ oid }) => oid === nodeIds[0])?.layout?.parentId;
    return targets.filter((target) => target.layout?.parentId === parentId).map(({ oid }) => oid);
  };
  const movesFor = async (key: DesignOrderKey | DesignStackKey): Promise<DesignOrderMove[]> => {
    if (!isDesignStackKey(key)) return designOrderMoves(nodeIds, targets, key);
    const parentId = targets.find(({ oid }) => oid === nodeIds[0])?.layout?.parentId;
    const siblings = await Promise.all(order().map((id) => runtime!.getNodeDetails(id)));
    // One in the flow without a height of its own is drawn below all others.
    return parentId ? designStackMoves(nodeIds, siblings.map(({ oid, styles: { position, zIndex = "auto" } }) =>
      ({ oid, height: position === "static" && zIndex === "auto" ? null : zIndex })), parentId, key) : [];
  };
  const isCurrent = () => !stopped && input.isCurrent() && !!runtime && designFrameRuntime(workspaceId, frame.file) === runtime &&
    runtime.sourceVersion === frame.sourceVersion && runtime.isActive?.() !== false && isCurrentDesignPageOwner(owner) &&
    designWorkspaceView(workspaceId).activeTheme === theme;
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("The layer or its page changed meanwhile. Press the key again.");
  };
  const prepared = prepareDesignMovementFrame(workspaceId, frame).then((current) => { frame = current; });
  const ready = (async () => {
    await prepared;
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
      const moves = await movesFor(keys.shift()!);
      if (stopped) return;
      if (!moves.length) continue;
      shown = true;
      for (const { nodeId } of moves) moved.add(nodeId);
      for (const move of moves) if (Object.keys(move.styles).length) styles.set(move.nodeId, { ...styles.get(move.nodeId), ...move.styles });
      const ids = order();
      for (const { nodeId, beforeId } of moves) {
        ids.splice(ids.indexOf(nodeId), 1);
        ids.splice(beforeId ? ids.indexOf(beforeId) : ids.length, 0, nodeId);
      }
      // Each step starts from the saved order again. The frame notes one place
      // per layer to go back to, and that has to be the saved one.
      const geometries = await runtime!.previewLayout({
        updates: moves.flatMap(({ nodeId }) => styles.has(nodeId) ? [{ nodeId, styles: styles.get(nodeId)! }] : []),
        cancelMoves: true, moves: designPlaces(ids, moved).map((place) => ({ ...place, parentId: moves[0]!.parentId })),
        nodeIds: [...nodeIds], children: false,
      });
      if (stopped) return;
      input.paint(geometries);
      await measure();
    }
  })().finally(() => { running = null; });
  const restore = async () => {
    await running?.catch(() => {});
    // Also after another edit was saved first: the document lives on with
    // what the keys showed.
    if (!shown || !runtime || designFrameRuntime(workspaceId, frame.file) !== runtime) return;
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
    await prepared;
    assertCurrent();
    const { x, y, width: w, height: h, z } = frame;
    // Undo or another edit right after the key waits in line behind this one,
    // so the place in line is taken before the last step is drawn.
    const { result } = await applyDesignEditCached(workspaceId, frame, async () => {
      await run();
      assertCurrent();
      const ids = order(), parentId = targets.find(({ oid }) => oid === nodeIds[0])?.layout?.parentId;
      if (!parentId || (ids.join() === first && !styles.size)) return null;
      const operations = designPlaces(ids, moved).flatMap(({ nodeId, beforeId }): DesignOperation[] => [
        { operationId: crypto.randomUUID(), type: "node.move", nodeId, parentId, beforeId },
        ...(styles.has(nodeId) ? [{ operationId: crypto.randomUUID(), type: "node.set-styles" as const, nodeId, styles: styles.get(nodeId)!,
          scope: "auto" as const, responsiveContext: "base" as const, stateContext: "default" as const }] : []),
      ]);
      return {
        schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`, actor: { kind: "human", id: "desktop" },
        intent: "Change the order", createdAt: Date.now(), operations,
      };
    }, { movementGuard: { sourceVersion: frame.sourceVersion, geometry: { x, y, w, h, z } }, isCurrent })
      .catch((error: unknown) => { assertCurrent(); throw error; });
    if (!result) return stop();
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
