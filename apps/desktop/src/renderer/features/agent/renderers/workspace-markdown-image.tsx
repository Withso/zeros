import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { withImageDownloadFilename } from "@zeros/protocol/file-media";
import { readWorkspaceFile, type ReadFileResult } from "@/renderer/platform/files";
import { workspaceFileAccessKey } from "@/renderer/platform/workspace-file-scope";
import { KeyedAsyncCache } from "@/renderer/shared/lib/keyed-async-cache";
import { getActiveBridge } from "@/renderer/platform/bridge/active-bridge";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import { useBridgeStatus } from "@/renderer/platform/bridge/use-bridge";
import { workspaceOp } from "@/renderer/platform/bridge/workspace-bridge";
import { chatMarkdownPathTarget } from "../chat-markdown-path";

const IMAGE_FRESHNESS_MS = 30_000;
const workspaceImages = new KeyedAsyncCache<string | null>({
  maxEntries: 32,
  maxWeight: 24 * 1024 * 1024,
  weightOf: (source) => (source?.length ?? 0) * 2,
});

export function WorkspaceMarkdownImage({
  cwd, reference, openable = false, ...props
}: { cwd: string; reference: string; openable?: boolean } & ComponentProps<"img">) {
  const image = useRef<HTMLImageElement>(null);
  const cloud = isCloudWorkspace(cwd);
  const status = useBridgeStatus(cwd);
  const path = chatMarkdownPathTarget(reference, cwd, false)?.path;
  const access = workspaceFileAccessKey(cwd);
  const identity = JSON.stringify([access, path]);
  const [loaded, setLoaded] = useState<{ identity: string; source: string | null } | null>(null);
  const requestedIdentity = useRef<string | null>(null);
  const previousStatus = useRef(status);

  const load = useCallback(() => {
    if (!path) return;
    requestedIdentity.current = identity;
    void workspaceImages.load(identity, async () => {
      if (workspaceFileAccessKey(cwd) !== access) throw new Error("Workspace access changed");
      const bridge = getActiveBridge();
      if (cloud && !bridge) throw new Error("Workspace is disconnected");
      // A passive transcript must never wake a workspace just to load an image.
      const result = cloud && bridge
        ? await workspaceOp(bridge, "file.read", { workspaceId: cwd, path }, 10_000, true) as ReadFileResult | null
        : await readWorkspaceFile(cwd, path);
      if (workspaceFileAccessKey(cwd) !== access) throw new Error("Workspace access changed");
      return result?.kind === "image" && result.dataUrl
        ? withImageDownloadFilename(result.dataUrl, path) : null;
    }, { maxAgeMs: IMAGE_FRESHNESS_MS }).then((source) => {
      if (requestedIdentity.current === identity && workspaceFileAccessKey(cwd) === access)
        setLoaded({ identity, source });
    }).catch(() => {});
  }, [access, cwd, cloud, identity, path]);

  useEffect(() => {
    if (!path) return;
    let active = true;
    const observer = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver((entries) => {
        if (!active || !entries.some((entry) => entry.isIntersecting)) return;
        observer?.disconnect();
        load();
      }, { rootMargin: "200px 0px" });
    if (observer && image.current) observer.observe(image.current);
    else load();
    return () => {
      active = false;
      requestedIdentity.current = null;
      observer?.disconnect();
    };
  }, [load, path]);

  useEffect(() => {
    const reconnected = status === "connected" && previousStatus.current !== status;
    previousStatus.current = status;
    if (reconnected && requestedIdentity.current === identity && workspaceImages.peekSnapshot(identity).error) load();
  }, [identity, load, status]);

  if (!path) return null;
  const cached = workspaceImages.peekSnapshot(identity).data;
  const source = cached === undefined && loaded?.identity === identity ? loaded.source : cached;
  const open = openable ? { "data-file-path": reference, role: "link", tabIndex: 0 } : null;
  return <img {...props} {...open} ref={image} src={source ?? undefined} decoding="async" />;
}
