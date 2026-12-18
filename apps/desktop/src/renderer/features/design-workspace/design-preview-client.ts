import type { DesignPreviewCatalog, DesignPreviewImage } from "@zeros/protocol/cloud-design";
import type { ScenePictureReader, SceneSheetReader } from "./design-scene-pictures";

export type PreviewDirectory = DesignPreviewCatalog["directories"][number];
export type PreviewPage = PreviewDirectory["pages"][number];
export type PreviewRevision = Pick<PreviewDirectory, "directory" | "directoryId" | "revision">;

/** A repository-scoped reader. The view cannot construct a wire message or
 * fall back to an editor operation when a host has no editing capability. */
export interface DesignPreviewClient {
  catalog(signal: AbortSignal): Promise<DesignPreviewCatalog>;
  image(target: PreviewRevision & { frameId: string }, signal: AbortSignal, known?: DesignPreviewImage): Promise<DesignPreviewImage>;
  pictures(target: PreviewRevision, pageId: string): {
    cacheKey: string;
    read: ScenePictureReader;
    readSheet: SceneSheetReader;
  };
}
