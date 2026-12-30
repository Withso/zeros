import { revealInFinder } from "@/renderer/platform/app";
import { nativeListen } from "@/renderer/platform/runtime";
import { toast } from "@/renderer/shared/ui/primitives/elements";

/** Every save the app window completes confirms itself once, with the way to
 * find the copy. */
export function showMediaSaved(path: string): void {
  showSaved(path.split("/").pop() || path, () => revealInFinder(path));
}

export function showSaved(what: string, reveal: () => Promise<unknown>): void {
  toast.success(`Saved ${what}`, {
    action: {
      label: "Show in Finder",
      onClick: () => { void reveal().catch(() => toast.error("Couldn’t show this file in Finder.")); },
    },
  });
}

export function listenForMediaSaves(): Promise<() => void> {
  return nativeListen<{ path?: unknown }>("media-saved", payload => {
    if (typeof payload?.path === "string" && payload.path.startsWith("/")) showMediaSaved(payload.path);
  });
}
