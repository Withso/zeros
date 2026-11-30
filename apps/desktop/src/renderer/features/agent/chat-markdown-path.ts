import { filePillPath } from "@/renderer/shell/workbench/file-pill-navigation";

export function chatMarkdownPathTarget(
  path: string,
  cwd: string | null | undefined,
  reveal: boolean,
): { kind: "workspace" | "finder"; path: string } | null {
  const external = path.startsWith("/") || path.startsWith("~/");
  const relative = path.startsWith("~/") ? null : filePillPath(cwd, path);
  if (relative) return { kind: "workspace", path: relative };
  if (external) return cwd && reveal ? { kind: "finder", path } : null;
  return cwd ? null : { kind: "workspace", path };
}
