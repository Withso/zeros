// PURPOSE: "Show the code": opens the file of a layer, or of one of its
// values, at the right line. The place is looked up in the file at the click,
// because lines move with every edit.

import type { DesignRuntimeAuthoredStyle } from "@zeros/protocol/design-runtime";
import { createContext, useMemo } from "react";

import { readWorkspaceFile } from "../../platform/files";
import type { DesignWorkspaceSnapshotWire } from "../../platform/git";
import type { DesignRuleQuery } from "./design-code-place";
import { designStyleShorthands } from "./design-style-provenance";
import { designFrameViews, designPresentedFrame } from "./state/design-frame-view";
import { designMainComponentOf } from "./state/design-main-component";
import { designComponentPartHost } from "./state/design-component-parts";
import { designWorkspaceSnapshotCache } from "./state/design-workspace-cache";

export interface DesignCodePlace { line: number; column?: number }

/** Opens a file of the checkout, at a place in its text when one is given. */
export type DesignOpenFile = (path: string, place?: DesignCodePlace) => void;

export interface DesignCodeTarget {
  /** The frame's file, relative to the Design folder. */
  frame: string;
  /** A layer of the frame; none for the frame itself. */
  nodeId?: string | null;
  /** One value of that layer, by its winning declaration. */
  style?: { property: string; authored: DesignRuntimeAuthoredStyle };
}

/** Null while the older tab shows, or where no file can be opened. */
export const DesignShowCodeContext = createContext<((target: DesignCodeTarget) => void) | null>(null);

/** A file that takes longer opens without waiting for its line. */
const READ_LIMIT_MS = 2_000;

export function useDesignShowCode(workspaceId: string | null, folder: string | null, directory: string | null, open: DesignOpenFile | undefined) {
  return useMemo(() => workspaceId && folder && directory && open
    ? (target: DesignCodeTarget) => {
      const steps = designCodeSteps(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data, directory, target);
      void Promise.race([
        findDesignCode(steps, (path) => readWorkspaceFile(folder, path)),
        new Promise<null>((resolve) => { window.setTimeout(resolve, READ_LIMIT_MS, null); }),
      ]).catch(() => null).then((found) => open(found?.path ?? steps.at(-1)!.path, found?.place ?? { line: 1 }));
    }
    : null, [directory, folder, open, workspaceId]);
}

/** One place to look at, in a file of the checkout. */
export interface DesignCodeStep {
  path: string;
  /** The frame itself has no line of its own. */
  layer?: { nodeId: string; property?: string };
  rule?: DesignRuleQuery;
}

/** Where to look, the nearest answer first; the last file always opens. */
export function designCodeSteps(
  snapshot: DesignWorkspaceSnapshotWire | undefined,
  directory: string,
  { frame: file, nodeId, style }: DesignCodeTarget,
): DesignCodeStep[] {
  const root = directory.replace(/\/+$/, ""), inFolder = (path: string) => `${root}/${path}`;
  const frame = designPresentedFrame(designFrameViews(snapshot).find((candidate) => candidate.file === file));
  // A part of a placed component is written in the component's own file.
  const main = designMainComponentOf(frame, nodeId);
  const layer = main?.layer ? { path: inFolder(main.file), nodeId: main.layer }
    : nodeId ? { path: inFolder(file), nodeId: designComponentPartHost(nodeId) } : null;
  const steps: DesignCodeStep[] = [];
  if (style && layer) {
    const { authored } = style, properties = [style.property, ...designStyleShorthands(style.property)];
    if (authored.origin === "inline") {
      for (const property of new Set([authored.declared ?? style.property, ...properties])) steps.push({ path: layer.path, layer: { nodeId: layer.nodeId, property } });
    } else if (authored.selector) {
      const component = authored.component && frame?.instances && Object.hasOwn(frame.instances.components, authored.component)
        ? frame.instances.components[authored.component]!.file : null;
      const source = authored.sourceId ? snapshot?.styleSources?.find(({ id }) => id === authored.sourceId)?.path : null;
      const path = authored.origin === "source" ? source : authored.origin === "linked" ? authored.file && inFolder(authored.file)
        : authored.component ? component && inFolder(component) : inFolder(file);
      if (path) steps.push({ path, rule: { selector: authored.selector, properties, value: authored.value } });
    }
  }
  if (layer) steps.push({ path: layer.path, layer: { nodeId: layer.nodeId } });
  return [...steps, { path: inFolder(file) }];
}

export async function findDesignCode(
  steps: readonly DesignCodeStep[],
  read: (path: string) => Promise<{ kind: string; content?: string } | null>,
): Promise<{ path: string; place: DesignCodePlace } | null> {
  const { designLayerPlace, designRulePlace } = await import("./design-code-place");
  const sources = new Map<string, Promise<string | null>>();
  for (const { path, layer, rule } of steps) {
    if (!sources.has(path)) sources.set(path, read(path).then((file) => file?.kind === "text" ? file.content ?? null : null, () => null));
    const source = await sources.get(path);
    if (source == null) continue;
    const place = rule ? designRulePlace(source, rule, /\.html?$/i.test(path)) : layer ? designLayerPlace(source, layer.nodeId, layer.property) : { line: 1 };
    if (place) return { path, place };
  }
  return null;
}
