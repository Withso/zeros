import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { Download, FileCode2, Maximize2 } from "lucide-react";
import {
  parseHtmlArtifact,
  parseVisualization,
  type Visualization,
} from "@zeros/protocol/visualize";
import { htmlFrameName } from "../../../../../shared/html-frame-name";
import { useAppThemeRevision, useThemeVariant } from "../../../shared/theme/use-theme-variant";
import { Button, Dialog, DialogCloseButton, DialogContent, DialogTitle, DialogTrigger } from "../../../shared/ui/primitives";
import { useDocumentAddress } from "../../../platform/use-document-address";
import { loadWorkspaceFileRead, useWorkspaceFileReadSnapshot } from "../../../shell/workspace-file-data-cache";
import { useCloudWorkspaceStatus } from "../../../shell/sidebar-cloud-mark";
import { htmlCardNotesScope, type HtmlPage } from "../../browser/annotate-html-page";
import { HtmlAnnotateBar, HtmlAnnotateButton, HtmlAnnotateLayer, useHtmlAnnotate } from "../../browser/html-annotate";
import type { AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "./types";
import { visualizationSnapshot } from "./visualization-result";

type Kit = typeof import("../../../shared/visualize/html");

// Leaving a chat unmounts its cards, so each card's view outlives it here.
const views = new Map<string, { state: unknown; height: number }>();
const viewLimit = 64;
const defaultHeight = 360;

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
  const [ready, setReady] = useState(false);
  const saved = useRef(views.get(id) ?? { state: null, height: defaultHeight });
  const [height, setHeight] = useState(saved.current.height);
  const frame = useRef<HTMLIFrameElement>(null);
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
      // The wider dialog reports its own layout. Only the inline frame sizes the transcript.
      const nextHeight = !expanded && Number.isFinite(event.data.height)
        ? Math.max(160, Math.min(660, event.data.height)) : saved.current.height;
      saved.current = { state: event.data.state, height: nextHeight };
      setHeight(nextHeight);
      setReady(true);
      views.delete(id);
      views.set(id, saved.current);
      if (views.size > viewLimit) views.delete(views.keys().next().value!);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [id, expanded]);

  useEffect(() => {
    if (bundle) frame.current?.contentWindow?.postMessage({
      type: "zeros-appearance", variant, palette: bundle.kit.liveColors(getComputedStyle(document.documentElement)),
    }, "*");
  }, [bundle, variant, revision]);

  if (error) return <p className="text-red-text">Unable to load the visualization kit. Reopen the chat to retry.</p>;

  const save = async () => {
    if (bundle) download(doc.title, await bundle.kit.visualizationHtml(doc, false, saved.current.state));
  };

  const view = bundle && <iframe
    ref={frame}
    className="block w-full border-0"
    title={doc.title}
    sandbox="allow-scripts"
    referrerPolicy="no-referrer"
    height={height}
    style={expanded ? { height: "80vh" } : undefined}
    srcDoc={bundle.html}
    onLoad={event => event.currentTarget.contentWindow?.postMessage({
      type: "zeros-appearance", variant, palette: bundle.kit.liveColors(getComputedStyle(document.documentElement)), restore: saved.current.state,
    }, "*")}
  />;
  return (
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <section className="my-2 overflow-hidden rounded-lg border border-border2 bg-bg1"
        aria-busy={!ready} aria-label={ready ? undefined : "Loading visualization"}>
        {expanded || !view ? <div aria-hidden style={{ height }} /> : view}
        <div className="flex items-center justify-end gap-1 border-t border-border1 p-2">
          <Button variant="ghost" size="compact" disabled={!ready} onClick={save}><Download />Save HTML</Button>
          <DialogTrigger asChild>
            <Button variant="secondary" size="compact" disabled={!ready}><Maximize2 />Expand</Button>
          </DialogTrigger>
        </div>
      </section>
      {expanded && <DialogContent className="max-w-6xl overflow-hidden" style={{ width: "94vw" }} aria-describedby={undefined}>
        <DialogTitle className="sr-only">{doc.title}</DialogTitle>
        <div className="flex items-center justify-between px-4 py-2">
          <Button variant="ghost" size="compact" disabled={!ready} onClick={save}><Download />Save HTML</Button>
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

interface ArtifactPage { address: string | null; html: string }

/** An artifact's page. Only Zeros' own frame around it tells main what it shows. */
function ArtifactFrame({ title, name, page: { address, html }, height, frameRef, onLoad }: {
  title: string; name: string; page: ArtifactPage; height?: string; frameRef?: Ref<HTMLIFrameElement>; onLoad?: () => void;
}) {
  return <iframe
    ref={frameRef}
    name={name}
    className="block w-full border-0"
    title={title}
    sandbox="allow-scripts"
    referrerPolicy="no-referrer"
    height={defaultHeight}
    style={height ? { height } : undefined}
    onLoad={onLoad}
    {...(address ? { src: address } : { srcDoc: html })}
  />;
}

/** The artifact on its own, large, where a person can make notes on it for this chat. */
function LargeArtifact({ title, name, page, about, chatId, heading, save, close }: {
  title: string; name: string; page: ArtifactPage; about: HtmlPage; chatId: string | null; heading: ReactNode; save: () => void; close: () => void;
}) {
  const [turn, setTurn] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null), root = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- each turn is a document of its own, also with the same text
  const document = useMemo(() => ({}), [page.address, page.html, turn]);
  const annotate = useHtmlAnnotate({
    frame: { ref: frame, name, kind: "card", document }, page: about, scope: htmlCardNotesScope(chatId ?? "", about), chatId,
    active: true, root: () => root.current, onSent: close,
  });
  // In a field of the page, Esc is that page's own, and it tells this window to close.
  const closes = useRef(close);
  closes.current = annotate.annotating ? () => {} : close;
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (frame.current && event.source === frame.current.contentWindow && event.data?.type === "zeros-visualization-close") closes.current();
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  return (
    <DialogContent ref={root} className="max-w-6xl overflow-hidden" style={{ width: "94vw" }} aria-describedby={undefined} onEscapeKeyDown={annotate.onEscapeKeyDown}>
      <DialogTitle className="sr-only">{title}</DialogTitle>
      {annotate.annotating ? <HtmlAnnotateBar annotate={annotate} onReload={() => setTurn(turn + 1)} /> : (
        <div className="flex items-center justify-between gap-2 px-4 py-2">
          {heading}
          <div className="flex shrink-0 items-center gap-1">
            <HtmlAnnotateButton annotate={annotate} size="compact" />
            <Button variant="ghost" size="compact" onClick={save}><Download />Save HTML</Button>
            <DialogCloseButton />
          </div>
        </div>
      )}
      <div className="relative overflow-hidden">
        <ArtifactFrame key={turn} frameRef={frame} title={title} name={name} page={page} height="80vh" onLoad={annotate.onLoad} />
        <HtmlAnnotateLayer annotate={annotate} />
      </div>
    </DialogContent>
  );
}

function Artifact({ title, source, about, chatId }: { title: string; source?: string; about: HtmlPage; chatId: string | null }) {
  const [kit, setKit] = useState<Kit>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let current = true;
    import("../../../shared/visualize/html").then(loaded => { if (current) setKit(loaded); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, []);

  const name = htmlFrameName("card", useId());
  const html = useMemo(() => source ? kit?.htmlArtifactHtml(source, true) : undefined, [kit, source]);
  const address = useDocumentAddress(html);
  // An edit keeps the last page on screen until the next one has its address, and with it the notes on it.
  const [page, setPage] = useState<ArtifactPage>();
  if (html && address !== undefined && (page?.html !== html || page.address !== address)) setPage({ address, html });

  if (error) return <p className="text-red-text">Unable to load the artifact. Reopen the chat to retry.</p>;

  const save = () => { if (kit && source) download(title, kit.htmlArtifactHtml(source)); };
  const heading = <div className="flex min-w-0 items-center gap-2">
    <FileCode2 className="size-4 shrink-0 text-fg3" aria-hidden />
    <span className="truncate text-fg1">{title}</span>
    <span className="shrink-0 text-fg3">HTML artifact</span>
  </div>;
  return (
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <section className="my-2 overflow-hidden rounded-lg border border-border2 bg-bg1" aria-busy={!ready} aria-label={ready ? title : "Loading artifact"}>
        <div className="flex items-center justify-between gap-2 border-b border-border1 p-2">
          {heading}
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="compact" disabled={!ready} onClick={save}><Download />Save HTML</Button>
            <DialogTrigger asChild>
              <Button variant="secondary" size="compact" disabled={!ready}><Maximize2 />Open</Button>
            </DialogTrigger>
          </div>
        </div>
        {expanded || !page ? <div aria-hidden style={{ height: defaultHeight }} />
          : <ArtifactFrame title={title} name={name} page={page} onLoad={() => setReady(true)} />}
      </section>
      {expanded && page && <LargeArtifact title={title} name={name} page={page} about={about} chatId={chatId} heading={heading} save={save} close={() => setExpanded(false)} />}
    </Dialog>
  );
}

function FileArtifact({ title, cwd, path, chatId }: { title: string; cwd: string; path: string; chatId: string | null }) {
  const snapshot = useWorkspaceFileReadSnapshot({ cwd, path });
  // A passive read never wakes a stopped Cloud machine; it reads again as the workspace starts.
  const status = useCloudWorkspaceStatus(cwd);
  const asleep = status === "stopped" || status === "failed";
  useEffect(() => { if (!asleep) void loadWorkspaceFileRead({ cwd, path }, { maxAgeMs: 0 }).catch(() => {}); }, [cwd, path, status, asleep]);
  const file = snapshot.data;
  if (file?.kind === "text" && file.content) return <Artifact title={title} source={file.content} about={{ kind: "file", path }} chatId={chatId} />;
  if (asleep) return <p className="text-fg3">Start the workspace to show {path}.</p>;
  if (!file && !snapshot.error) return <Artifact title={title} about={{ kind: "file", path }} chatId={chatId} />;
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
  // Nobody can write in the chat of a transcript that is only read, so it takes no notes either.
  const chatId = ctx.transcriptReadOnly ? null : ctx.chatId;
  if ("html" in doc) return <Artifact key={key} title={doc.title} source={doc.html} about={{ kind: "artifact", id: message.id, title: doc.title }} chatId={chatId} />;
  if (!ctx.attachmentCwd) return <p className="text-red-text">Open the workspace to show {doc.path}.</p>;
  return <FileArtifact key={key} title={doc.title} cwd={ctx.attachmentCwd} path={doc.path} chatId={chatId} />;
}
