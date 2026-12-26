import { BrowserWindow, protocol, type IpcMainInvokeEvent } from "electron";
import { randomBytes } from "node:crypto";
import { DESIGN_CAPTURE_HTML_BYTES } from "@zeros/protocol/design-capture";
import { HTML_ARTIFACT_SCHEME, htmlArtifactFileLimit } from "@zeros/protocol/visualize";

// Sent as a header so the document gets this policy instead of inheriting the
// app's: agent-authored script runs, in an opaque origin, with nothing to load.
export const ARTIFACT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";

/** Agent-authored documents, and live Design frames without the engine's own address, held for whoever shows them. A document is
 * reachable only by its unguessable address and belongs to one app window. */
export class ArtifactDocuments {
  private readonly documents = new Map<string, { owner: number; html: string }>();

  open(owner: number, input: Record<string, unknown>): string {
    const html = input.html;
    // The limit is in bytes; the wrapper the card adds is well under the slack. A Design frame has its images inside.
    const limit = input.kind === "design" ? DESIGN_CAPTURE_HTML_BYTES : htmlArtifactFileLimit + 4096;
    if (typeof html !== "string" || !html || html.length > limit) throw new Error("Invalid artifact");
    if (this.documents.size >= 32) this.documents.delete(this.documents.keys().next().value!);
    const token = randomBytes(32).toString("hex");
    this.documents.set(token, { owner, html });
    return `${HTML_ARTIFACT_SCHEME}://artifact/${token}`;
  }
  close(owner: number, url?: unknown): void {
    for (const [token, document] of this.documents) {
      if (document.owner === owner && (url === undefined || url === `${HTML_ARTIFACT_SCHEME}://artifact/${token}`)) this.documents.delete(token);
    }
  }
  response(request: { url: string; method: string }): Response {
    const token = new RegExp(`^${HTML_ARTIFACT_SCHEME}://artifact/([a-f0-9]{64})$`).exec(request.url)?.[1];
    const document = token && request.method === "GET" ? this.documents.get(token) : undefined;
    if (!document) return new Response("Not found.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return new Response(document.html, { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": ARTIFACT_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    } });
  }
}

/** True for a navigation that would replace a loaded artifact with another
 * kind of page. The policy cannot stop a document navigating itself, which
 * would send data out and show a remote page in the card. */
export function leavesArtifact(frameUrl: string | undefined, targetUrl: string, isMainFrame: boolean): boolean {
  const artifact = `${HTML_ARTIFACT_SCHEME}:`;
  return !isMainFrame && !!frameUrl?.startsWith(artifact) && !targetUrl.startsWith(artifact);
}

const documents = new ArtifactDocuments();
const observed = new WeakSet<Electron.WebContents>();
function owner(event: IpcMainInvokeEvent): Electron.WebContents {
  if (event.senderFrame !== event.sender.mainFrame || !BrowserWindow.fromWebContents(event.sender)) throw new Error("Artifacts require the app window");
  if (!observed.has(event.sender)) {
    observed.add(event.sender);
    const id = event.sender.id;
    event.sender.once("destroyed", () => documents.close(id));
    event.sender.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) documents.close(id);
    });
  }
  return event.sender;
}
export function registerArtifactProtocolPrivileges(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: HTML_ARTIFACT_SCHEME, privileges: { standard: true, secure: true } }]);
}
export function installArtifactProtocol(): void {
  protocol.handle(HTML_ARTIFACT_SCHEME, request => documents.response(request));
}
export function guardArtifactFrames(contents: Electron.WebContents): void {
  contents.on("will-frame-navigate", details => {
    if (leavesArtifact(details.frame?.url, details.url, details.isMainFrame)) details.preventDefault();
  });
}
export function openArtifact(args: Record<string, unknown>, event: IpcMainInvokeEvent): string {
  return documents.open(owner(event).id, args);
}
export function closeArtifact(args: Record<string, unknown>, event: IpcMainInvokeEvent): void {
  if (typeof args.url !== "string") throw new Error("Invalid artifact");
  documents.close(owner(event).id, args.url);
}
