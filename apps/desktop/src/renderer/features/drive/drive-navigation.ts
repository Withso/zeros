import { useLayoutEffect, useRef } from "react";
import type { DriveFile } from "../../platform/drive";

export interface Selection {
  id: string;
  folder: string;
  file?: DriveFile;
  history?: boolean;
  edit?: boolean;
}
const key = "zeros.drive.tree.v1";
export function readTree() {
  const fallback = { selected: null as Selection | null, opened: [] as string[] };
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!saved) return fallback;
    const { selected, opened } = saved;
    return {
      selected:
        typeof selected?.id === "string" && typeof selected.folder === "string"
          ? { id: selected.id as string, folder: selected.folder as string }
          : null,
      opened: Array.isArray(opened) ? opened.filter((x): x is string => typeof x === "string").slice(-200) : [],
    };
  } catch {
    return fallback;
  }
}
export function remember(selected: Selection | null, opened: Set<string>) {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        selected: selected && { id: selected.id, folder: selected.folder },
        opened: [...opened].slice(-200),
      }),
    );
  } catch {
    /* Preferences can be unavailable. */
  }
}

export function useDriveScroll(location: string) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const storage = key + ".scroll." + location;
    let top = 0;
    try {
      top = Number(localStorage.getItem(storage)) || 0;
    } catch {
      /* Optional. */
    }
    const apply = () => {
      node.scrollTop = top;
    };
    apply();
    const observer = new ResizeObserver(apply);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    const changed = () => {
      top = node.scrollTop;
    };
    node.addEventListener("scroll", changed);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", changed);
      try {
        localStorage.setItem(storage, String(top));
      } catch {
        /* Optional. */
      }
    };
  }, [location]);
  return ref;
}
