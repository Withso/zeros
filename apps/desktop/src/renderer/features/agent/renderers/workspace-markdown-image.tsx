import { useEffect, useRef, useState, type ComponentProps } from "react";
import { fileMediaType } from "@zeros/protocol/file-media";
import { readWorkspaceFile, type ReadFileResult } from "@/renderer/platform/files";
import { workspaceFileAccessKey } from "@/renderer/platform/workspace-file-scope";
import { KeyedAsyncCache } from "@/renderer/shared/lib/keyed-async-cache";
import { getActiveBridge } from "@/renderer/platform/bridge/active-bridge";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import { useBridgeStatus } from "@/renderer/platform/bridge/use-bridge";
import { workspaceOp } from "@/renderer/platform/bridge/workspace-bridge";
import { fileRefPath } from "../markdown-file-path";
import { chatMarkdownPathTarget } from "../chat-markdown-path";

export function workspaceMarkdownImageReference(src: string): string | null {
  const path = fileRefPath(src, true);
  return path && fileMediaType(path)?.kind === "image" ? path : null;
}

const workspaceImages = new KeyedAsyncCache<string | null>({
  maxEntries: 32,
  maxWeight: 24 * 1024 * 1024,
  weightOf: (source) => (source?.length ?? 0) * 2,
});

export function WorkspaceMarkdownImage({
  cwd, reference, ...props
}: { cwd: string; reference: string } & ComponentProps<"img">) {
  const image = useRef<HTMLImageElement>(null);
  const cloud = isCloudWorkspace(cwd);
  const status = useBridgeStatus(cwd);
  const path = chatMarkdownPathTarget(reference, cwd, false)?.path;
  const access = workspaceFileAccessKey(cwd);
  const identity = JSON.stringify([access, path]);
  const [loaded, setLoaded] = useState<{ identity: string; source: string | null } | null>(null);

  useEffect(() => {
    if (!path) return;
    let active = true;
    const load = () => {
      void workspaceImages.load(identity, async () => {
        if (workspaceFileAccessKey(cwd) !== access) throw new Error("Workspace access changed");
        const bridge = getActiveBridge();
        // A passive transcript must never wake a workspace just to load an image.
        const result = cloud
          ? bridge && await workspaceOp(bridge, "file.read", { workspaceId: cwd, path }, 10_000, true) as ReadFileResult | null
          : await readWorkspaceFile(cwd, path);
        if (workspaceFileAccessKey(cwd) !== access) throw new Error("Workspace access changed");
        if (result?.kind !== "image" || !result.dataUrl) return null;
        const filename = path.split("/").pop();
        // Preserve the default Save image name in the native menu for inline bytes.
        return filename ? result.dataUrl.replace(
          /^(data:image\/[a-z0-9.+-]+)(;base64,)/i,
          (_, mime: string, base64: string) => `${mime};zeros-filename=${encodeURIComponent(filename)}${base64}`,
        ) : result.dataUrl;
      }, { maxAgeMs: 0 }).then((source) => {
        if (active && workspaceFileAccessKey(cwd) === access) setLoaded({ identity, source });
      }).catch(() => {});
    };
    const observer = typeof IntersectionObserver === "undefined" ? null :
      new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer?.disconnect();
        load();
      }, { rootMargin: "200px 0px" });
    if (observer && image.current) observer.observe(image.current);
    else load();
    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [access, cwd, cloud, identity, path, status]);

  return <img {...props} ref={image} src={loaded?.identity === identity ? loaded.source ?? undefined : undefined} decoding="async" />;
}
