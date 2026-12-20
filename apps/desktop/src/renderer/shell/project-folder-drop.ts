import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useActiveOrganization } from "../features/team/team-store";
import { localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { nativeDroppedFolderPath, useNativeRuntime } from "../platform/runtime";
import { useOptionalAddProject } from "./add-project-provider";

/** The outline Home and the sidebar show while something from Finder is
 *  dragged over them. */
export const PROJECT_DROP_CLS = "ring-highlighted-bright/30 ring-2 ring-inset";

function draggingFiles(e: React.DragEvent): boolean {
  return e.dataTransfer?.types.includes("Files") ?? false;
}

/** The first dropped item that is a folder. Files are ignored. */
export function droppedFolderFile(data: DataTransfer): File | null {
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    if (!item.webkitGetAsEntry?.()?.isDirectory) continue;
    const file = item.getAsFile();
    if (file) return file;
  }
  return null;
}

export interface ProjectFolderDrop {
  /** A Finder drag is over the target. */
  over: boolean;
  handlers: Partial<
    Pick<
      React.DOMAttributes<HTMLElement>,
      "onDragEnter" | "onDragOver" | "onDragLeave" | "onDrop"
    >
  >;
}

/** Drop one folder from Finder to add it as a project, through Open project's
 *  steps. Local only: cloud organizations add projects from GitHub. */
export function useProjectFolderDrop(): ProjectFolderDrop {
  const addProject = useOptionalAddProject();
  const { ready } = useNativeRuntime();
  const organization = useActiveOrganization();
  const enabled =
    addProject !== null &&
    ready &&
    (!organization || organization.isPersonal || localWorkShowsEverywhere());
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const openProject = addProject?.openProject;

  // A drag that ends outside the window never sends dragleave here.
  useEffect(() => {
    if (!over) return;
    const reset = () => {
      depth.current = 0;
      setOver(false);
    };
    document.addEventListener("dragend", reset);
    document.addEventListener("drop", reset);
    return () => {
      document.removeEventListener("dragend", reset);
      document.removeEventListener("drop", reset);
    };
  }, [over]);

  const handlers = useMemo<ProjectFolderDrop["handlers"]>(() => {
    if (!enabled || !openProject) return {};
    return {
      onDragEnter: (e) => {
        if (!draggingFiles(e)) return;
        e.preventDefault();
        depth.current += 1;
        setOver(true);
      },
      onDragOver: (e) => {
        if (!draggingFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      },
      onDragLeave: (e) => {
        if (!draggingFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      },
      onDrop: (e) => {
        if (!draggingFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        const file = droppedFolderFile(e.dataTransfer);
        if (!file) return;
        void nativeDroppedFolderPath(file)
          .then((path) => {
            if (path) openProject({ path });
          })
          .catch(() => {});
      },
    };
  }, [enabled, openProject]);

  return { over: enabled && over, handlers };
}
