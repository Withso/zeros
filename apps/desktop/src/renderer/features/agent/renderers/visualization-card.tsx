import { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileCode2, Maximize2 } from "lucide-react";
import {
  parseHtmlArtifact,
  parseVisualization,
  type Visualization,
} from "@zeros/protocol/visualize";
import { useAppThemeRevision, useThemeVariant } from "../../../shared/theme/use-theme-variant";
import { Button, Dialog, DialogCloseButton, DialogContent, DialogTitle, DialogTrigger } from "../../../shared/ui/primitives";
import { isNativeRuntime, nativeInvoke } from "../../../platform/runtime";
import { loadWorkspaceFileRead, useWorkspaceFileReadSnapshot } from "../../../shell/workspace-file-data-cache";
import { useCloudWorkspaceStatus } from "../../../shell/sidebar-cloud-mark";
import type { AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "./types";
import { visualizationSnapshot } from "./visualization-result";

type Kit = typeof import("../../../shared/visualize/html");

// Leaving a chat unmounts its cards, so each card's view outlives it here.
const views = new Map<string, unknown>();
const viewLimit = 64;

function download(title: string, html: string) {
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = (title.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 80) || "visualization") + ".html";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function Viewer({ doc, id }: { doc: Visualization; id: string }) {
  const [bundle, setBundle] = useState<{ html: string; kit: Kit }>();
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(360);
  const frame = useRef<HTMLIFrameElement>(null);
  const state = useRef<unknown>(views.get(id) ?? null);
  const variant = useThemeVariant();
  const revision = useAppThemeRevision();

  useEffect(() => {
    let current = true;
    import("../../../shared/visualize/html").then(async kit => {
      const html = await kit.visualizationHtml(doc, true);
      if (current) setBundle({ kit, html });
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [doc]);

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      if (event.data?.type === "zeros-visualization-close") setExpanded(false);
      if (event.data?.type !== "zeros-visualization") return;
      state.current = event.data.state;
      views.delete(id);
      views.set(id, event.data.state);
      if (views.size > viewLimit) views.delete(views.keys().next().value!);
      if (Number.isFinite(event.data.height)) setHeight(Math.max(160, Math.min(660, event.data.height)));
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [id]);

  useEffect(() => {
    if (bundle) frame.current?.contentWindow?.postMessage({
      type: "zeros-appearance", variant, palette: bundle.kit.liveColors(getComputedStyle(document.documentElement)),
    }, "*");
  }, [bundle, variant, revision]);

  if (error) return <p className="text-red-text">Unable to load the visualization kit. Reopen the chat to retry.</p>;
  if (!bundle) return <div aria-busy="true" aria-label="Loading visualization" className="h-64 rounded-lg bg-bg1-raised" />;

  const save = async () => {
    download(doc.title, await bundle.kit.visualizationHtml(doc, false, state.current));
  };

  const view = <iframe
    ref={frame}
    className="block w-full border-0"
    title={doc.title}
    sandbox="allow-scripts"
    referrerPolicy="no-referrer"
    height={height}
    style={expanded ? { height: "80vh" } : undefined}
    srcDoc={bundle.html}
    onLoad={event => event.currentTarget.contentWindow?.postMessage({
      type: "zeros-appearance", variant, palette: bundle.kit.liveColors(getComputedStyle(document.documentElement)), restore: state.current,
    }, "*")}
  />;
  return (
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <section className="my-2 overflow-hidden rounded-lg border border-border2 bg-bg1">
        {expanded ? <div style={{ height }} /> : view}
        <div className="flex items-center justify-end gap-1 border-t border-border1 p-2">
          <Button variant="ghost" size="compact" onClick={save}><Download />Save HTML</Button>
          <DialogTrigger asChild>
            <Button variant="secondary" size="compact"><Maximize2 />Expand</Button>
          </DialogTrigger>
        </div>
      </section>
      {expanded && <DialogContent className="max-w-6xl overflow-hidden" style={{ width: "94vw" }} aria-describedby={undefined}>
        <DialogTitle className="sr-only">{doc.title}</DialogTitle>
        <div className="flex items-center justify-between px-4 py-2">
          <Button variant="ghost" size="compact" onClick={save}><Download />Save HTML</Button>
          <DialogCloseButton />
        </div>
        {view}
      </DialogContent>}
    </Dialog>
  );
}

export function VisualizationCard({ message, ctx }: { message: AgentToolMessage; ctx: RendererContext }) {
  const snapshot = visualizationSnapshot(message);
  const doc = useMemo(() => parseVisualization(snapshot), [snapshot]);
  if (ctx.attachmentImagesActive === false) return null;
  if (!doc) return <p className="text-red-text">Incomplete visualization. Ask the agent to compile and present it again.</p>;
  const id = JSON.stringify([ctx.chatId, ctx.attachmentCwd, message.id, message.resultRevision, snapshot]);
  return <Viewer key={id} id={id} doc={doc} />;
}

function Artifact({ title, source }: { title: string; source: string }) {
  const [kit, setKit] = useState<Kit>();
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // undefined while the app is asked for an address; null where there is none.
  const [address, setAddress] = useState<string | null>();
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    let current = true;
    import("../../../shared/visualize/html").then(loaded => { if (current) setKit(loaded); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (frame.current && event.source === frame.current.contentWindow &&
          event.data?.type === "zeros-visualization-close") setExpanded(false);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);

  const html = useMemo(() => kit?.htmlArtifactHtml(source, true), [kit, source]);
  // The app serves the document from its own address: a srcdoc frame would
  // inherit the app's script policy, which blocks the artifact's own script.
  useEffect(() => {
    if (!html) return;
    if (!isNativeRuntime()) { setAddress(null); return; }
    let current = true, opened: string | undefined;
    const close = () => { if (opened) void nativeInvoke("artifact_close", { url: opened }).catch(() => {}); };
    nativeInvoke<string>("artifact_open", { html }).then(url => {
      opened = url;
      if (current) setAddress(url); else close();
    }, () => { if (current) setAddress(null); });
    return () => { current = false; setAddress(undefined); close(); };
  }, [html]);

  if (error) return <p className="text-red-text">Unable to load the artifact. Reopen the chat to retry.</p>;
  if (!kit || !html || address === undefined) return <div aria-busy="true" aria-label="Loading artifact" className="h-64 rounded-lg bg-bg1-raised" />;

  const save = () => download(title, kit.htmlArtifactHtml(source));
  const view = <iframe
    ref={frame}
    className="block w-full border-0"
    title={title}
    sandbox="allow-scripts"
    referrerPolicy="no-referrer"
    height={360}
    style={expanded ? { height: "80vh" } : undefined}
    {...(address ? { src: address } : { srcDoc: html })}
  />;
  const heading = <div className="flex min-w-0 items-center gap-2">
    <FileCode2 className="size-4 shrink-0 text-fg3" aria-hidden />
    <span className="truncate text-fg1">{title}</span>
    <span className="shrink-0 text-fg3">HTML artifact</span>
  </div>;
  return (
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <section className="my-2 overflow-hidden rounded-lg border border-border2 bg-bg1" aria-label={title}>
        <div className="flex items-center justify-between gap-2 border-b border-border1 p-2">
          {heading}
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="compact" onClick={save}><Download />Save HTML</Button>
            <DialogTrigger asChild>
              <Button variant="secondary" size="compact"><Maximize2 />Open</Button>
            </DialogTrigger>
          </div>
        </div>
        {expanded ? <div style={{ height: 360 }} /> : view}
      </section>
      {expanded && <DialogContent className="max-w-6xl overflow-hidden" style={{ width: "94vw" }} aria-describedby={undefined}>
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <div className="flex items-center justify-between gap-2 px-4 py-2">
          {heading}
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="compact" onClick={save}><Download />Save HTML</Button>
            <DialogCloseButton />
          </div>
        </div>
        {view}
      </DialogContent>}
    </Dialog>
  );
}

function FileArtifact({ title, cwd, path }: { title: string; cwd: string; path: string }) {
  const snapshot = useWorkspaceFileReadSnapshot({ cwd, path });
  // A passive read never wakes a stopped Cloud machine; it reads again as the workspace starts.
  const status = useCloudWorkspaceStatus(cwd);
  const asleep = status === "stopped" || status === "failed";
  useEffect(() => { if (!asleep) void loadWorkspaceFileRead({ cwd, path }, { maxAgeMs: 0 }).catch(() => {}); }, [cwd, path, status, asleep]);
  const file = snapshot.data;
  if (file?.kind === "text" && file.content) return <Artifact title={title} source={file.content} />;
  if (asleep) return <p className="text-fg3">Start the workspace to show {path}.</p>;
  if (!file && !snapshot.error) return <div aria-busy="true" aria-label="Loading artifact" className="h-64 rounded-lg bg-bg1-raised" />;
  return <p className="text-red-text">{file?.kind === "too-large" ? `${path} is larger than 2 MB, so it cannot be shown as an artifact.`
    : `Unable to read ${path}. Ask the agent to write the file and present it again.`}</p>;
}

/** A standalone document with its own design system: unlike a kit
 * visualization it is never sent the Zeros appearance. */
export function HtmlArtifactCard({ message, ctx }: { message: AgentToolMessage; ctx: RendererContext }) {
  const snapshot = visualizationSnapshot(message);
  const doc = useMemo(() => parseHtmlArtifact(snapshot), [snapshot]);
  if (ctx.attachmentImagesActive === false) return null;
  if (!doc) return <p className="text-red-text">Incomplete HTML artifact. Ask the agent to present it again.</p>;
  const key = JSON.stringify([ctx.chatId, ctx.attachmentCwd, message.id, message.resultRevision]);
  if ("html" in doc) return <Artifact key={key} title={doc.title} source={doc.html} />;
  if (!ctx.attachmentCwd) return <p className="text-red-text">Open the workspace to show {doc.path}.</p>;
  return <FileArtifact key={key} title={doc.title} cwd={ctx.attachmentCwd} path={doc.path} />;
}
