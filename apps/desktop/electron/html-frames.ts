import { webFrameMain, type WebContents, type WebFrameMain } from "electron";
import { HTML_ARTIFACT_SCHEME } from "@zeros/protocol/visualize";
import { htmlFrameKind, type HtmlFrameKind } from "../shared/html-frame-name";

/** The frames that show an HTML file or an HTML artifact, by frame-tree id. A page can change `window.name`, so a frame
 * counts by the name the app made it with. */
const frames = new Map<number, { name: string; kind: HtmlFrameKind; loads: number; left?: () => void }>();

const DOCUMENTS: Record<HtmlFrameKind, RegExp> = {
  file: /^about:srcdoc(#|$)/,
  // Without an address for it, the app hands the card its document directly.
  card: new RegExp(`^(${HTML_ARTIFACT_SCHEME}://artifact/[a-f0-9]{64}$|about:srcdoc(#|$))`),
};

function inHtmlFile(frame: WebFrameMain | null): boolean {
  try {
    for (let at = frame; at; at = at.parent) if (frames.get(at.frameTreeNodeId)?.kind === "file") return true;
  } catch { /* A frame that is gone has no parent to read. */ }
  return false;
}

/** The page of an HTML file never leaves its frame, and no frame in it goes anywhere. The frame may run Zeros' own
 * script, so a document from elsewhere must not get in. The app's own changes to the page raise no navigation here.
 * An artifact may leave its page: `left` hears of it at once, long before the next page has loaded. */
export function guardHtmlFrames(contents: WebContents, left: (frameName: string) => void): void {
  contents.on("frame-created", (_event, { frame }) => {
    if (!frame || frame.parent !== contents.mainFrame) return;
    const { name, frameTreeNodeId } = frame, kind = htmlFrameKind(name);
    if (!kind) return;
    const live = new Set(contents.mainFrame.framesInSubtree.map(kept => kept.frameTreeNodeId));
    for (const id of frames.keys()) if (!live.has(id)) frames.delete(id);
    frames.set(frameTreeNodeId, { name, kind, loads: 0 });
  });
  contents.on("will-frame-navigate", details => {
    if (inHtmlFile(details.frame)) details.preventDefault();
  });
  contents.on("did-frame-navigate", (_event, url, _code, _status, isMainFrame, processId, routingId) => {
    const known = isMainFrame ? undefined : frames.get(webFrameMain.fromId(processId, routingId)?.frameTreeNodeId ?? -1);
    if (!known) return;
    known.loads += 1;
    known.left?.();
    if (!DOCUMENTS[known.kind].test(url)) left(known.name);
  });
}

export const isHtmlFrame = (frame: WebFrameMain): boolean => frames.has(frame.frameTreeNodeId);

/** The name of the frame whose page has the keyboard, also when a frame inside that page has it. */
export function htmlFrameWithKeyboard(contents: WebContents): string | null {
  try {
    for (let at = contents.focusedFrame; at; at = at.parent) {
      const known = frames.get(at.frameTreeNodeId);
      if (known) return known.name;
    }
  } catch { /* A frame that is gone has no parent to read. */ }
  return null;
}

export function currentHtmlFrame(contents: WebContents, name: unknown): WebFrameMain | null {
  return contents.mainFrame.framesInSubtree.find(frame =>
    !frame.isDestroyed() && frames.get(frame.frameTreeNodeId)?.name === name) ?? null;
}

/** Puts the picker into the page the app shows in this frame, once. It is never put there by itself: a page that
 * replaces its document (an artifact can) leaves the picker behind. Only the app changes the page of an HTML file, so
 * there it goes on in the new document. A script never answers when its document goes before it ran. */
export async function placePickerInHtmlFrame(
  contents: WebContents, name: unknown, inject: (frame: WebFrameMain) => Promise<boolean>,
): Promise<boolean> {
  for (;;) {
    const frame = currentHtmlFrame(contents, name), known = frame && frames.get(frame.frameTreeNodeId);
    if (!known || !DOCUMENTS[known.kind].test(frame.url)) return false;
    const { loads } = known, left = new Promise<false>(resolve => { known.left = () => resolve(false); });
    const placed = await Promise.race([inject(frame), left]);
    if (known.loads === loads) return placed;
    if (known.kind !== "file") return false;
  }
}
