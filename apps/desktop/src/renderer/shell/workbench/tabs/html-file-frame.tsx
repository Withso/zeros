import { useId, type Ref } from "react";

import { htmlFrameName } from "../../../../../shared/html-frame-name";
import { HTML_PREVIEW_CSP } from "./html-preview-document";

/** Whether a frame can carry a policy that binds every document in it, also one that has none of its own. */
const holdsPolicy = typeof HTMLIFrameElement !== "undefined" && "csp" in HTMLIFrameElement.prototype;
// React has no type for the attribute.
const policy: Record<string, string> = { csp: HTML_PREVIEW_CSP };

/** The page of an HTML file. Its frame has no origin and no network, and nothing of the page runs. The sandbox lets
 * scripts in only so that main can put Zeros' own picker there; the frame's policy allows none, from the first byte of
 * each document, and main cancels every navigation of the frame (electron/html-frames.ts). */
export function HtmlFileFrame({ html, title, name, frameRef, onLoad }: {
  html: string; title: string; name?: string; frameRef?: Ref<HTMLIFrameElement>; onLoad?: () => void;
}) {
  const own = htmlFrameName("file", useId());
  return (
    <iframe
      ref={frameRef}
      name={name ?? own}
      onLoad={onLoad}
      {...policy}
      sandbox={holdsPolicy ? "allow-scripts" : ""}
      referrerPolicy="no-referrer"
      title={title}
      srcDoc={html}
      className="block h-full w-full border-0"
      // A page of the frame's own scheme lets the frame's ground through. In the dark app that would be white under a dark page.
      style={{ background: "white", colorScheme: "light" }}
    />
  );
}
