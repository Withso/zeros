import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { formatDesignAddress, type designPictureAnswerSchema, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import type { z } from "zod";
import { drawDesignAgentFrame, readableDesignAgentCanvas, readDesignAgentFrame, type DesignAgentDrawing } from "./agent-frame";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentPlace } from "./agent-target";
import { DesignBrowserBusyError } from "./capture-client";
import { withDesignDirectoryNameLease } from "./directory-registry";
import { designUnknownThemeMessage, readDesignThemeNames } from "./document";
import { readSharedCanvasContext } from "./document-storage";

/** What `design_picture` answers, and its PNG as base64. It writes nothing. */
export async function pictureOfDesign({ target: asked, theme, width, height, maxSize }: DesignToolInput<"design_picture">, place: DesignAgentPlace, signal?: AbortSignal): Promise<{ answer: z.infer<typeof designPictureAnswerSchema>; png: string }> {
  const address = readDesignAgentAddress(asked, place);
  const target = formatDesignAddress(address);
  const { file, id, ...folder } = designAgentTarget(address, await designAgentFolders(place));
  if (!file || file.endsWith("/")) throw new DesignAgentToolError("invalid", target, "A picture shows a frame or one of its layers.");
  return withDesignDirectoryNameLease(folder.checkout.root, folder.directory, async () => {
    const { canvas } = await readableDesignAgentCanvas(folder.address, readSharedCanvasContext(folder.checkout.root));
    const source = await readDesignAgentFrame(folder, file);
    const layer = id === undefined ? undefined : designFrameLayers(source).find(({ key }) => key === id)?.renderId;
    if (id !== undefined && layer === undefined) throw new DesignAgentToolError("not_found", target);
    if (theme !== undefined) {
      const themes = await readDesignThemeNames(folder.checkout.root);
      if (!themes.includes(theme)) throw new DesignAgentToolError("invalid", target, designUnknownThemeMessage(theme, themes));
    }
    const drawn = await drawDesignAgentFrame(folder, file, source, canvas, {
      theme, width, height, picture: { maxSize, ...(layer === undefined ? {} : { layer }) } }, signal).catch(error => {
      if (signal?.aborted) throw error;
      if (error instanceof DesignBrowserBusyError) throw new DesignAgentToolError("busy", target);
      throw new DesignAgentToolError("unavailable", target, "The browser could not draw this frame.");
    });
    if (!drawn) throw new DesignAgentToolError("unavailable", target, "This computer has no browser to take pictures with.");
    if (!drawn.picture) throw new DesignAgentToolError("invalid", target, nothingToSee(drawn, layer!));
    folder.memory?.saw(folder, file, source);
    const { data: png, scale, ...size } = drawn.picture;
    return { png, answer: { target, theme: drawn.theme, ...size, scale: Number(scale.toPrecision(4)) } };
  });
}

function nothingToSee({ layers, width, height }: DesignAgentDrawing, id: string): string {
  const layer = layers.find(([drawn]) => drawn === id);
  if (!layer) return "That layer is hidden.";
  const [, x, y, across, down] = layer;
  if (!across || !down) return "That layer has no size of its own. Take a picture of the layer around it.";
  const at = `That layer is at ${Math.round(x!)},${Math.round(y!)}, outside the frame's ${width}x${height}.`;
  return x! + across > 0 && y! + down > 0 ? `${at} A larger width or height shows it, unless it is in a box that scrolls.` : at;
}
