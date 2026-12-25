// PURPOSE: The main component an instance on the canvas comes from, and the
// way to it. A main that is only a file beside the canvas is moved there
// first, which is one undoable edit.

import type { DesignFrameInstances } from "@zeros/protocol/design-catalog";
import { designComponentPartOf } from "@zeros/protocol/design-runtime";
import { toast } from "../../../shared/ui/primitives";
import { errorMessage } from "../design-workspace-error";
import { designComponentPartHost } from "./design-component-parts";
import { selectDesignTargets } from "./design-selection";
import { designWorkspaceSnapshotCache, moveDesignComponentCached } from "./design-workspace-cache";

export interface DesignMainComponent {
  component: string;
  file: string;
  onCanvas: boolean;
  /** The layer of the main that the selected part was made from. */
  layer: string | null;
}

/** Of a selected instance, or of one of its parts or slots; null for any
 * other layer and for an instance whose component is gone. */
export function designMainComponentOf(
  frame: { instances?: DesignFrameInstances } | null | undefined,
  nodeId: string | null | undefined,
): DesignMainComponent | null {
  const instances = frame?.instances;
  if (!instances || !nodeId) return null;
  const host = designComponentPartHost(nodeId);
  const component = Object.hasOwn(instances.hosts, host) ? instances.hosts[host]!.component : null;
  if (component === null || !Object.hasOwn(instances.components, component)) return null;
  const { file, frame: onCanvas } = instances.components[component]!;
  return { component, file, onCanvas, layer: designComponentPartOf(nodeId)?.part.replace(/#.*$/, "") ?? null };
}

/** Whether a part of an instance is an instance itself, one that its main
 * component holds. Known only while that main is a frame of the project. */
export function isDesignNestedInstance(
  frame: { instances?: DesignFrameInstances } | null,
  nodeId: string,
  frameOf: (file: string) => { instances?: DesignFrameInstances } | undefined,
): boolean {
  const main = designMainComponentOf(frame, nodeId);
  const hosts = main?.layer ? frameOf(main.file)?.instances?.hosts : undefined;
  return !!hosts && Object.hasOwn(hosts, main!.layer!);
}

/** Selects the main component and brings it into view. */
export async function openDesignMainComponent(input: Parameters<typeof open>[0]): Promise<void> {
  await open(input).catch((error: unknown) => {
    toast.error(input.main.onCanvas ? "Couldn’t open the main component" : "Couldn’t move the main to the canvas", { description: errorMessage(error) });
  });
}

async function open({ workspaceId, folder, main, pageId, reveal }: {
  workspaceId: string;
  folder: string;
  main: DesignMainComponent;
  /** The page a main beside the canvas is moved to. */
  pageId: string | undefined;
  reveal(target: { files: readonly string[]; pageId?: string }): void;
}): Promise<void> {
  const target = main.onCanvas ? { file: main.file, pageId: undefined }
    : (await moveDesignComponentCached(workspaceId, main.component, pageId)).frame;
  const pages = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.pages;
  reveal({ files: [target.file], pageId: target.pageId ?? pages?.find((page) => page.frameFiles.includes(target.file))?.id });
  await selectDesignTargets({ workspaceId, folder, targets: [{ frame: target.file, ...(main.layer ? { nodeId: main.layer } : {}) }] });
}
