// The folder new projects go into: the last one that was used, on this Mac only.
import { useEffect, useState } from "react";

import { workspaceInspectFolder } from "../../platform/git";
import { getSetting, setSetting } from "../../platform/settings";

const KEY = "project-parent-folder-v1";

function rememberedParentFolder(): string {
  const saved = getSetting<unknown>(KEY, "");
  return typeof saved === "string" && saved.startsWith("/") ? saved : "";
}

/** Call once a project was really created or cloned there. */
export function rememberParentFolder(folder: string): void {
  setSetting(KEY, folder);
}

/** A dialog's Parent folder field. Each opening starts with the remembered
 * folder, or empty once that folder is gone. */
export function useParentFolder(active: boolean) {
  const [folder, setFolder] = useState("");
  useEffect(() => {
    if (!active) return;
    const saved = rememberedParentFolder();
    setFolder(saved);
    if (!saved) return;
    let current = true;
    workspaceInspectFolder(saved).catch(() => {
      if (current) setFolder(shown => (shown === saved ? "" : shown));
    });
    return () => {
      current = false;
    };
  }, [active]);
  return [folder, setFolder] as const;
}
