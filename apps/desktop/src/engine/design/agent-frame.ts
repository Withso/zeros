import type { DesignMeasurement, DesignMeasureRequest } from "@zeros/design-runtime/agent-measure";
import { DESIGN_TOOL_LIMITS } from "@zeros/design-runtime/agent-tools";
import { DesignAgentToolError, type DesignAgentFolder } from "./agent-target";
import { measureDesignFrame } from "./capture-client";
import type { CanvasDocument } from "./document-model";
import { DEFAULT_FRAME_HEIGHT, DEFAULT_FRAME_WIDTH, readBoundedDesignFrameSource } from "./document-storage";
import { prepareFrameRenderSource } from "./render-preparation";
import { withDesignTheme } from "./source";
import { readDesignThemeCatalog } from "./themes";

export const readDesignAgentFrame = (folder: DesignAgentFolder, file: string): Promise<string> =>
  readBoundedDesignFrameSource(folder.checkout.root, file).catch(() => {
    throw new DesignAgentToolError("not_found", `${folder.address}${file}`);
  });

export type DesignAgentDrawing = DesignMeasurement & { theme: string | null; width: number; height: number };

/** Lays a frame out as the canvas shows it, unless `view` says otherwise.
 * Null when this computer has no browser. */
export async function drawDesignAgentFrame(folder: DesignAgentFolder, file: string, source: string, canvas: CanvasDocument,
  view: Partial<Pick<DesignMeasureRequest, "width" | "height" | "styles" | "picture">> & { theme?: string }, signal?: AbortSignal): Promise<DesignAgentDrawing | null> {
  const { theme = readDesignThemeCatalog(canvas).baseId, ...asked } = view;
  const place = canvas.frames[file];
  const side = (value: number) => Math.min(DESIGN_TOOL_LIMITS.layoutSide, Math.max(1, Math.round(value)));
  const width = side(asked.width ?? place?.w ?? DEFAULT_FRAME_WIDTH), height = side(asked.height ?? place?.h ?? DEFAULT_FRAME_HEIGHT);
  const { sanitized, sourceVersion } = await prepareFrameRenderSource(folder.checkout.root, source, { width, height }, undefined, undefined, file, canvas);
  const measurement = await measureDesignFrame({ ...asked, revision: sourceVersion, html: theme === null ? sanitized : withDesignTheme(sanitized, theme), width, height }, signal);
  return measurement && { ...measurement, theme, width, height };
}
