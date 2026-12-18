import type { DesignLibraryAction, DesignLibraryResult } from "@zeros/protocol/cloud-design";
import type { DesignPlayback, BoardAction, BoardResult, DesignLiveInput } from "@zeros/protocol/cloud-design";
import type { DesignLayerPatch, DesignLayers, DesignPreviewCatalog, DesignPreviewImage } from "@zeros/protocol/cloud-design";
import type { ScenePictureReader, SceneSheetReader } from "./design-scene-pictures";

export type PreviewDirectory = DesignPreviewCatalog["directories"][number];
export type PreviewPage = PreviewDirectory["pages"][number];
export type PreviewRevision = Pick<PreviewDirectory, "directory" | "directoryId" | "revision">;

export interface LayerChange {
  nodeId: string;
  expectedRevision: string;
  patch: DesignLayerPatch;
}

/** Only a catalog that opted into layer editing may expose these operations. */
export interface DesignPreviewClient {
  identity?: { owner: string; repository: string };
  library?(action: DesignLibraryAction, signal: AbortSignal): Promise<DesignLibraryResult>;
  inspect?(target: PreviewRevision & { frameId: string; inspect: import("@zeros/protocol/cloud-design").DesignInspectionTarget }, signal: AbortSignal): Promise<DesignPreviewImage>;
  play?(target: PreviewRevision & { frameId: string; playback: DesignPlayback }, signal: AbortSignal): Promise<DesignPreviewImage | undefined>;
  live?(target: PreviewRevision & { pageId: string; itemId: string; url: string; input?: DesignLiveInput }, signal: AbortSignal): Promise<DesignPreviewImage | undefined>;
  board?(target: PreviewRevision & { pageId: string; action: BoardAction }, signal: AbortSignal): Promise<BoardResult>;
  layers(target: PreviewRevision & { frameId: string }, signal: AbortSignal, edit?: LayerChange): Promise<DesignLayers>;
  catalog(signal: AbortSignal): Promise<DesignPreviewCatalog>;
  image(target: PreviewRevision & { frameId: string }, signal: AbortSignal, known?: DesignPreviewImage): Promise<DesignPreviewImage>;
  pictures(target: PreviewRevision, pageId: string): {
    cacheKey: string;
    read: ScenePictureReader;
    readSheet: SceneSheetReader;
  };
}
