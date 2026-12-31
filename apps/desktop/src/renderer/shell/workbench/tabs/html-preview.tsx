import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { fileMediaType } from "@zeros/protocol/file-media";

import { htmlFrameName } from "../../../../../shared/html-frame-name";
import { htmlFileNotesScope, parseHtmlPage } from "@/renderer/features/browser/annotate-html-page";
import { HtmlAnnotateBar, HtmlAnnotateButton, HtmlAnnotateLayer, useHtmlAnnotate } from "@/renderer/features/browser/html-annotate";
import { useDocumentActive } from "@/renderer/state/use-document-active";
import { loadWorkspaceFileRead } from "../../workspace-file-data-cache";
import { bytesToBase64, workspaceMediaBytes } from "../../workspace-media-bytes";
import { WorkbenchEmptyState } from "../tab-status";
import { useOpenFileInWorkbench } from "../use-open-file";
import { HtmlFileFrame } from "./html-file-frame";
import { buildHtmlPreviewDocument, type HtmlPreviewAsset } from "./html-preview-document";
import type { HtmlPreviewSlots } from "./html-preview-slots";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Reads one relative stylesheet or image through the workspace file reader
 *  (Local engine or cloud worker), within the reader's own path policy. */
async function loadAsset(cwd: string, path: string, maxAgeMs: number): Promise<HtmlPreviewAsset | null> {
  const media = fileMediaType(path);
  if (!/\.css$/i.test(path) && media?.kind !== "image") return null;
  const result = await loadWorkspaceFileRead({ cwd, path }, { maxAgeMs });
  if (/\.css$/i.test(path)) return result.kind === "text" ? { kind: "css", text: result.content ?? "" } : null;
  if (result.kind !== "image" || !media) return null;
  const bytes = await workspaceMediaBytes(cwd, result, MAX_IMAGE_BYTES);
  return bytes ? { kind: "image", dataUrl: `data:${media.mimeType};base64,${bytesToBase64(bytes)}` } : null;
}

/** The file of a note chosen in the list of another file. Its preview goes on with Annotate, unless it takes too long to come. */
let opening: { scope: string; pageUrl: string; until: number } | null = null;
const OPENING_MS = 10_000;

/** An HTML file drawn in a closed-off frame. Nothing
 *  in it runs or reaches the network; relative CSS and images come from the
 *  workspace. Built once per file content, while the viewer is visible.
 *  Without `slots` nobody can make notes on it. */
export function HtmlPreview({
  html,
  cwd,
  path,
  active,
  slots,
  onReload,
}: {
  html: string;
  cwd: string | undefined;
  path: string;
  active: boolean;
  slots?: HtmlPreviewSlots;
  /** Reads the file itself again. */
  onReload?: () => void;
}) {
  const visible = useDocumentActive(active);
  const [turn, setTurn] = useState(0);
  const [built, setBuilt] = useState<{ html: string; turn: number; document: string | null } | null>(null);
  const current = built?.html === html && built.turn === turn ? built : null, reloads = built?.turn !== turn && turn > 0;
  useEffect(() => {
    if (!visible || !cwd || current) return;
    const controller = new AbortController();
    buildHtmlPreviewDocument(html, path, assetPath => loadAsset(cwd, assetPath, reloads ? 0 : 15_000), controller.signal).then(
      document => { if (!controller.signal.aborted) setBuilt({ html, turn, document }); },
      () => { if (!controller.signal.aborted) setBuilt({ html, turn, document: null }); },
    );
    return () => controller.abort();
  }, [visible, cwd, path, html, turn, current, reloads]);
  // A live edit keeps the last page on screen until its rebuild lands.
  const shown = current ? current.document : built?.document ?? null, shownTurn = built?.turn ?? 0;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- each turn is a document of its own, also with the same text
  const page = useMemo(() => shown === null ? null : {}, [shown, shownTurn]);

  const ref = useRef<HTMLIFrameElement>(null), box = useRef<HTMLDivElement>(null), name = htmlFrameName("file", useId());
  const scope = htmlFileNotesScope(cwd ?? ""), openFile = useOpenFileInWorkbench();
  const annotate = useHtmlAnnotate({
    frame: { ref, name, kind: "file", document: page }, page: { kind: "file", path }, scope, active: active && !!slots,
    root: () => box.current?.closest("[data-workbench-frame]") ?? box.current,
    onNavigate: useCallback((pageUrl: string) => {
      const to = parseHtmlPage(pageUrl);
      if (to?.kind !== "file") return;
      opening = { scope, pageUrl, until: performance.now() + OPENING_MS };
      openFile(to.path, { viewerMode: "preview" });
    }, [scope, openFile]),
  });
  const { annotating, available, electron, pageUrl, setDesignMode } = annotate, setAnnotating = slots?.setAnnotating;
  useLayoutEffect(() => {
    setAnnotating?.(annotating);
    return () => setAnnotating?.(false);
  }, [annotating, setAnnotating]);
  useEffect(() => {
    if (!electron || !available || !setAnnotating || opening?.scope !== scope || opening.pageUrl !== pageUrl) return;
    const { until } = opening;
    opening = null;
    if (performance.now() < until) setDesignMode(true);
  }, [electron, available, setAnnotating, scope, pageUrl, setDesignMode]);

  if (current && current.document === null)
    return <WorkbenchEmptyState type="files" message="This page couldn't be previewed." />;
  return (
    <div ref={box} data-testid="html-preview" className="relative h-full min-h-0 overflow-hidden" aria-busy={!current || undefined}>
      {shown !== null && <HtmlFileFrame key={shownTurn} frameRef={ref} name={name} onLoad={annotate.onLoad} html={shown} title={`Preview of ${path.split("/").pop() ?? path}`} />}
      {slots && <HtmlAnnotateLayer annotate={annotate} />}
      {slots?.button && createPortal(<HtmlAnnotateButton annotate={annotate} size="dense" />, slots.button)}
      {slots?.bar && annotating && createPortal(<HtmlAnnotateBar annotate={annotate} dense onReload={() => { setTurn(turn + 1); onReload?.(); }} />, slots.bar)}
    </div>
  );
}
