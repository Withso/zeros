import { designNodeHtmlInsertion, healDesignHtmlIdentities } from "@zeros/design-web/html";

export function designCaptureFrameSource(seed: string, rootId: string, html: string, file: string): string {
  const inserted = designNodeHtmlInsertion(seed, rootId, html, "replace-inner", file);
  return healDesignHtmlIdentities(inserted.source, { within: inserted }).source;
}
