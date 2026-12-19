import { designComponentRegistry } from "./component-registry";
import { designDirectoryNameFor } from "./directory-registry";
import type { CanvasDocument } from "./document-model";
import { readCanvas } from "./document-storage";
import { frameStyleSources } from "./style-sources";
import { designTailwindVariables } from "./style-tailwind";
import { inspectSafeRegularFile, readSafeRegularFile } from "./safe-files";
import { designDependencyFingerprint, observeDesignFileDependency } from "./dependency-read-set";
import { componentHost } from "./components";
import { readSafeDesignBuffer } from "./assets";
import { createFramePreparer } from "@zeros/design-runtime/render-preparation";

export * from "@zeros/design-runtime/render-preparation";
export const { prepareFrameRenderSource, prepareDesignStylesheetPreview, composeRetainedFrameRender, composeFrameSrcDoc,
  designStylesheetCacheStatsForTests, resetDesignStylesheetCacheForTests } = createFramePreparer<CanvasDocument>({
  ...componentHost, designDirectoryNameFor, readCanvas, designComponentRegistry, frameStyleSources,
  designTailwindVariables, readSafeDesignBuffer, inspectSafeRegularFile, readSafeRegularFile,
  designDependencyFingerprint, observeDesignFileDependency,
});
