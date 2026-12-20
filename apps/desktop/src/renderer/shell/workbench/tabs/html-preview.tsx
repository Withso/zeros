import { useEffect, useState } from "react";
import { fileMediaType } from "@zeros/protocol/file-media";

import { useDocumentActive } from "@/renderer/state/use-document-active";
import { loadWorkspaceFileRead } from "../../workspace-file-data-cache";
import { bytesToBase64, workspaceMediaBytes } from "../../workspace-media-bytes";
import { WorkbenchEmptyState } from "../tab-status";
import { buildHtmlPreviewDocument, type HtmlPreviewAsset } from "./html-preview-document";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Reads one relative stylesheet or image through the workspace file reader
 *  (Local engine or cloud worker), within the reader's own path policy. */
async function loadAsset(cwd: string, path: string): Promise<HtmlPreviewAsset | null> {
  const media = fileMediaType(path);
  if (!/\.css$/i.test(path) && media?.kind !== "image") return null;
  const result = await loadWorkspaceFileRead({ cwd, path }, { maxAgeMs: 15_000 });
  if (/\.css$/i.test(path)) return result.kind === "text" ? { kind: "css", text: result.content ?? "" } : null;
  if (result.kind !== "image" || !media) return null;
  const bytes = await workspaceMediaBytes(cwd, result, MAX_IMAGE_BYTES);
  return bytes ? { kind: "image", dataUrl: `data:${media.mimeType};base64,${bytesToBase64(bytes)}` } : null;
}

/** An HTML file drawn in a sandboxed, scriptless, opaque-origin frame. Nothing
 *  in it runs or reaches the network; relative CSS and images come from the
 *  workspace. Built once per file content, while the viewer is visible. */
export function HtmlPreview({
  html,
  cwd,
  path,
  active,
}: {
  html: string;
  cwd: string | undefined;
  path: string;
  active: boolean;
}) {
  const visible = useDocumentActive(active);
  const [built, setBuilt] = useState<{ html: string; document: string | null } | null>(null);
  const current = built?.html === html ? built : null;
  useEffect(() => {
    if (!visible || !cwd || current) return;
    const controller = new AbortController();
    buildHtmlPreviewDocument(html, path, assetPath => loadAsset(cwd, assetPath), controller.signal).then(
      document => { if (!controller.signal.aborted) setBuilt({ html, document }); },
      () => { if (!controller.signal.aborted) setBuilt({ html, document: null }); },
    );
    return () => controller.abort();
  }, [visible, cwd, path, html, current]);
  if (current && current.document === null)
    return <WorkbenchEmptyState type="files" message="This page couldn't be previewed." />;
  // A live edit keeps the last page on screen until its rebuild lands.
  const shown = current?.document ?? built?.document;
  return (
    <div data-testid="html-preview" className="h-full min-h-0" aria-busy={!current || undefined}>
      {shown && (
        <iframe
          sandbox=""
          referrerPolicy="no-referrer"
          title={`Preview of ${path.split("/").pop() ?? path}`}
          srcDoc={shown}
          className="block h-full w-full border-0"
        />
      )}
    </div>
  );
}
