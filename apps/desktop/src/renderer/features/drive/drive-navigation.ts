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

// Durable across reloads as well as ordinary navigation. A cold folder
// is initially empty, so wait for its rows before accepting a clamped offset.
const offsets = key + ".scroll";
function positions(): [string, number][] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(offsets) ?? "[]");
    return Array.isArray(saved)
      ? saved
          .filter((v): v is [string, number] => Array.isArray(v) && typeof v[0] === "string" && Number.isFinite(v[1]))
          .slice(-100)
      : [];
  } catch {
    return [];
  }
}
export function useDriveScroll(location: string) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let target = new Map(positions()).get(location) ?? 0;
    const restore = () => {
      node.scrollTop = target;
      if (node.scrollTop === target) observer.disconnect();
    };
    const observer = new ResizeObserver(restore);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    restore();
    const changed = () => {
      target = node.scrollTop;
      observer.disconnect();
    };
    const save = () => {
      try {
        const saved = positions().filter(([id]) => id !== location);
        if (node.scrollTop) saved.push([location, node.scrollTop]);
        localStorage.setItem(offsets, JSON.stringify(saved.slice(-100)));
      } catch {
        /* Optional preference. */
      }
    };
    node.addEventListener("scroll", changed);
    window.addEventListener("pagehide", save);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", changed);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [location]);
  return ref;
}
