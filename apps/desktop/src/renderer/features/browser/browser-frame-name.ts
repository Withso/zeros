import { ELSEWHERE_FRAME } from "../../../../shared/browser-frame-name";
import { workspacePreviewAvailable } from "../../platform/cloud-workspace-access";

/** The name of a tab's frame. Main reads in it where the tab's workspace runs (electron/ipc/iframe-elsewhere.ts), before the frame loads anything. */
export const browserFrameName = (tabId: string, scope: string | undefined): string =>
  `${workspacePreviewAvailable(scope ?? "") ? "zeros-browser-" : ELSEWHERE_FRAME}${tabId}`;
