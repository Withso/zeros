import { designTailwindVariables } from "./tailwind-variables";
import path from "node:path";
import { createFramePreparer, type FrameRenderOptions, type PreparationHost } from "./render-preparation";
import { layoutDesignCaptureSheets } from "./capture-sheet";
import type { DesignBatchCaptureRequest, DesignBatchCaptureReply } from "@zeros/protocol/design-capture";

export interface DesignRenderHost {
  capture(request: DesignBatchCaptureRequest, signal: AbortSignal): Promise<DesignBatchCaptureReply>;
  dispose(): Promise<void>;
}

export interface DesignSnapshot {
  sources: Readonly<Record<string, string>>;
  registry?: ReadonlyMap<string, string>;
  readText?(relativePath: string): Promise<string | null>;
  readAsset?(relativePath: string): Promise<Buffer | null>;
  frameStyleSources?: PreparationHost<DesignSnapshot>["frameStyleSources"];
}

function noDisk(): never { throw new Error("Design snapshot cannot access host files."); }

/** An immutable snapshot supplies all inputs. No missing asset or definition may fall through to the host filesystem. */
export function createSnapshotRuntime(snapshot: DesignSnapshot) {
  const registry = snapshot.registry ?? new Map<string, string>();
  const runtime = createFramePreparer<DesignSnapshot>({
    designDirectoryNameFor: () => "design",
    ...(snapshot.readText ? { readSnapshotText: snapshot.readText } : {}),
    registry: async () => registry,
    designComponentRegistry: () => ({ files: registry }),
    readCanvas: async () => snapshot,
    frameStyleSources: snapshot.frameStyleSources ?? (async () => []),
    designTailwindVariables,
    realpath: noDisk, readSafeRegularFile: noDisk, inspectSafeRegularFile: noDisk, diagnoseSafeRegularFile: noDisk,
    readSafeDesignBuffer: noDisk, observeDesignFileDependency: noDisk, designDependencyFingerprint: noDisk,
    lastGoodDesignComponentRender: () => undefined, rememberDesignComponentRender: () => {},
  });
  return {
    layout: layoutDesignCaptureSheets,
    prepare(file: string, source: string, viewport: { width: number; height: number }, options?: FrameRenderOptions) {
      return runtime.prepareFrameRenderSource(path.resolve("/"), source, viewport, snapshot.sources,
        async (root, resolved) => snapshot.readAsset?.(path.relative(root, resolved).split(path.sep).join("/")) ?? null,
        file, snapshot, options);
    },
  };
}
