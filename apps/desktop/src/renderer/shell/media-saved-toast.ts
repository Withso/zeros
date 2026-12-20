import { revealInFinder } from "@/renderer/platform/app";
import { nativeListen } from "@/renderer/platform/runtime";
import { toast } from "@/renderer/shared/ui/primitives/elements";

/** Every save the app window completes confirms itself once, with the way to
 * find the copy. */
export function showMediaSaved(path: string): void {
  const name = path.split("/").pop() || path;
  toast.success(`Saved ${name}`, {
    action: {
      label: "Show in Finder",
      onClick: () => { void revealInFinder(path).catch(() => toast.error("Couldn’t show this file in Finder.")); },
    },
  });
}

export function listenForMediaSaves(): Promise<() => void> {
  return nativeListen<{ path?: unknown }>("media-saved", payload => {
    if (typeof payload?.path === "string" && payload.path.startsWith("/")) showMediaSaved(payload.path);
  });
}
