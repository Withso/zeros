import { exportDesignPng } from "../../platform/design";
import { toast } from "../../shared/ui/primitives";
import { errorMessage } from "./design-workspace-error";
import { captureDesignRuntimeScreenshot } from "./state/design-selection";

/** Saves a frame, or one of its layers alone, as a PNG where the person says. */
export async function saveDesignPicture({ workspaceId, folder, frame, nodeId, name, scale }: {
  workspaceId: string;
  folder: string;
  frame: { file: string; sourceVersion: string };
  /** None for the frame itself, also when its own root is selected. */
  nodeId: string | null;
  name: string;
  scale: number;
}): Promise<void> {
  try {
    const screenshot = await captureDesignRuntimeScreenshot(workspaceId, folder, frame.file, frame.sourceVersion, nodeId, scale);
    if (!screenshot) throw new Error("The selected frame is not ready to export yet.");
    await exportDesignPng(screenshot.dataUrl, name);
  } catch (error) {
    toast.error("Couldn’t export the design", { description: errorMessage(error) });
  }
}
