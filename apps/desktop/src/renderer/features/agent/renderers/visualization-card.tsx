import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Maximize2 } from "lucide-react";
import { parseVisualization, type Visualization } from "@zeros/protocol/visualize";
import { useAppThemeRevision, useThemeVariant } from "../../../shared/theme/use-theme-variant";
import { Button, Dialog, DialogCloseButton, DialogContent, DialogTitle, DialogTrigger } from "../../../shared/ui/primitives";
import type { AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "./types";
import { visualizationSnapshot } from "./visualization-result";

type Kit = typeof import("../../../shared/visualize/html");

// Leaving a chat unmounts its cards, so each card's view outlives it here.
const views = new Map<string, unknown>();
const viewLimit = 64;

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
    const html = await bundle.kit.visualizationHtml(doc, false, state.current);
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = (doc.title.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 80) || "visualization") + ".html";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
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
