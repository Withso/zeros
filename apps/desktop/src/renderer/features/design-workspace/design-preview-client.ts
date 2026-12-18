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
  layers(target: PreviewRevision & { frameId: string }, signal: AbortSignal, edit?: LayerChange): Promise<DesignLayers>;
  catalog(signal: AbortSignal): Promise<DesignPreviewCatalog>;
  image(target: PreviewRevision & { frameId: string }, signal: AbortSignal, known?: DesignPreviewImage): Promise<DesignPreviewImage>;
  pictures(target: PreviewRevision, pageId: string): {
    cacheKey: string;
    read: ScenePictureReader;
    readSheet: SceneSheetReader;
  };
}
