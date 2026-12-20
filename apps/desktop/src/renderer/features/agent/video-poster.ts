import { useCallback, useEffect, useSyncExternalStore } from "react";
import { KeyedAsyncCache } from "@/renderer/shared/lib/keyed-async-cache";
import { loadWorkspaceFileRead } from "@/renderer/shell/workspace-file-data-cache";
import { openWorkspaceMedia } from "@/renderer/platform/file-media";
import { isNativeRuntime } from "@/renderer/platform/runtime";
import { workspaceFileAccessKey } from "@/renderer/platform/workspace-file-scope";

interface VideoPosterQuery { cwd: string; path: string }

// Small data URLs (a few KB each), so eviction never revokes a mounted image.
const posters = new KeyedAsyncCache<string | null>(128);
const keyFor = ({ cwd, path }: VideoPosterQuery) => JSON.stringify([workspaceFileAccessKey(cwd), path]);

async function readPoster({ cwd, path }: VideoPosterQuery): Promise<string | null> {
  const file = await loadWorkspaceFileRead({ cwd, path }, { maxAgeMs: 15_000 });
  if (file.kind !== "video") return null;
  const { videoPosterFrame } = await import("./composer-editor/video-context-files");
  if (file.dataUrl) return videoPosterFrame(file.dataUrl);
  if (!file.media) return null;
  const lease = await openWorkspaceMedia({ cwd, path, bytes: file.bytes, media: file.media });
  try {
    return await videoPosterFrame(lease.url);
  } finally {
    lease.release();
  }
}

/** A saved video's first frame, read once per workspace file and kept. A
 * missing or undecodable file resolves to null, so its pill keeps the icon; a
 * failed read (such as a sleeping cloud workspace) is retried on next mount. */
export function loadVideoPoster(query: VideoPosterQuery): Promise<string | null> {
  return posters.load(keyFor(query), () => readPoster(query));
}

export function useVideoPoster({ cwd, path, enabled }: {
  cwd?: string | null;
  path?: string;
  enabled: boolean;
}): string | null {
  const key = enabled && cwd && path && isNativeRuntime() ? keyFor({ cwd, path }) : null;
  const subscribe = useCallback(
    (listener: () => void) => key ? posters.subscribe(key, listener) : () => {},
    [key],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    useCallback(() => key ? posters.getSnapshot(key) : null, [key]),
    () => null,
  );
  useEffect(() => {
    if (key && cwd && path) void loadVideoPoster({ cwd, path }).catch(() => {});
  }, [key, cwd, path]);
  return snapshot?.data ?? null;
}
