// The frame of an HTML file's preview with hostile pages in it, next to a plain
// frame with the same page: what the plain one lets happen shows that an attack
// is real. `window.htmlFrames` shows pages and keeps what they say.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { isFromPickerFrame, sanitizePickerPicks } from "../features/browser/picker-message-guard";
import { setPrefs } from "../shared/theme/store";
import { Dialog, DialogContent, DialogTitle } from "../shared/ui/primitives";
import { HtmlFileFrame } from "../shell/workbench/tabs/html-file-frame";
import { buildHtmlPreviewDocument, HTML_PREVIEW_CSP } from "../shell/workbench/tabs/html-preview-document";

interface Shown {
  id: string;
  html: string;
  /** The sandbox of a plain frame; without it, the preview's own frame. */
  sandbox?: string;
}

setPrefs({ mode: new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark" });
const root = createRoot(document.getElementById("root")!);
const said: string[] = [];
const picks: unknown[] = [];
const frameOf = (id: string) => document.querySelector<HTMLIFrameElement>(`[data-frame="${id}"] iframe`)!;

addEventListener("message", (event) => {
  if (typeof event.data === "string") said.push(event.data);
  const file = document.querySelector<HTMLIFrameElement>('[data-frame="picked"] iframe');
  if (event.data?.type !== "zeros:picker:picks-changed" || !isFromPickerFrame(event, file?.contentWindow, true)) return;
  picks.push(sanitizePickerPicks(event.data, {
    origin: event.origin, closedOff: true, viewport: { width: file!.clientWidth, height: file!.clientHeight },
  }));
});

function show(pages: Shown[]) {
  flushSync(() => root.render(
    <div className="flex flex-wrap gap-1 p-1">
      {pages.map(({ id, html, sandbox }) => (
        <div key={id} data-frame={id} className="h-24 w-40">
          {sandbox === undefined ? <HtmlFileFrame html={html} title={id} />
            : <iframe sandbox={sandbox} title={id} srcDoc={html} className="block h-full w-full border-0" />}
        </div>
      ))}
    </div>,
  ));
}

/** A page with a note over it, a menu over both, and with `dialog` the app behind it all. */
function Covered({ dialog, rows }: { dialog: boolean; rows: number }) {
  const [text, setText] = useState("");
  const page = (
    <div data-frame="covered" className="relative h-80 w-full overflow-hidden">
      <HtmlFileFrame title="covered" html={'<body style="margin:0;height:100vh;background:linear-gradient(green,navy)">'} />
      <div data-note className="absolute top-8 left-8 z-dropdown flex h-32 w-64 bg-bg2">
        <textarea className="w-full bg-bg2 text-fg1 transition-opacity duration-slow" autoFocus value={text} onChange={(event) => setText(event.target.value)} />
      </div>
      <div className="pointer-events-none absolute inset-0 border-2 border-accent" />
    </div>
  );
  const menu = createPortal(<div data-menu className="fixed top-60 left-60 z-toast h-40 w-40 bg-red-solid" />, document.body);
  if (!dialog) return <div className="p-10">{page}{menu}</div>;
  return (
    <>
      <div data-behind className="relative z-panel p-1">{Array.from({ length: rows }, (_, row) => <p key={row} className="relative">Behind {row}</p>)}</div>
      <Dialog open>
        <DialogContent className="max-w-6xl overflow-hidden" aria-describedby={undefined}><DialogTitle className="sr-only">Page</DialogTitle>{page}</DialogContent>
      </Dialog>
      {menu}
    </>
  );
}

const harness = {
  policy: HTML_PREVIEW_CSP,
  said,
  picks,
  show,
  cleaned: (html: string) => buildHtmlPreviewDocument(html, "index.html", async () => null),
  post: (id: string, message: unknown) => frameOf(id).contentWindow!.postMessage(message, "*"),
  covered: (dialog: boolean, rows = 0) => flushSync(() => root.render(<Covered key={String(dialog)} dialog={dialog} rows={rows} />)),
};
declare global {
  interface Window { htmlFrames: typeof harness }
}
window.htmlFrames = harness;
