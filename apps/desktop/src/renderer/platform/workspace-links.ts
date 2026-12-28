import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { isRemoteDestinationValue, parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "./bridge/remote-host-bridge";
import { previewUnavailable } from "./cloud-workspace-access";
import { isLoopbackUrl } from "../../../shared/loopback-url";
import { toast } from "../shared/ui/primitives/elements/toast";

let noticeId: string | number | undefined;

/** A remote workspace can belong to the host service running on this very Mac. */
export function handleWorkspaceLoopback(folder: string | null | undefined, url: string): boolean {
  if (!folder || !isLoopbackUrl(url) || !normalizeExternalHttpUrl(url)) return false;
  const description = previewUnavailable(folder);
  if (!description) return false;

  let machine = "the cloud machine";
  if (isRemoteDestinationValue(folder)) {
    let target;
    try {
      target = parseRemoteWorkspaceKey(folder);
    } catch {
      return false;
    }
    if (!target) return false;
    const host = activeRemoteHostBridge()?.host(target.hostId);
    if (host?.carrier === "local") return false;
    machine = host?.name.trim() || "another computer";
  }
  // URL.host normalizes case and removes an explicit default port.
  const address = /^https?:\/\/([\w.:[\]-]+)(?:[/?#]|$)/i.exec(url)?.[1] ?? new URL(url).host;
  // A toast that has started to disappear would take its replacement with it.
  const id = noticeId !== undefined && toast.isShown(noticeId) ? noticeId : undefined;
  noticeId = toast.info(`${address} runs on ${machine}`, { id, description });
  return true;
}

// Only renderer-owned surfaces may supply an origin. In particular, attributes
// in provider-authored markup cannot mark a link as running on this Mac.
const origins = new WeakMap<EventTarget, string>();

export function registerWorkspaceLinks(element: HTMLElement, folder: string | undefined): void {
  if (folder) origins.set(element, folder);
  else origins.delete(element);
}

export function workspaceLinkOrigin(event: MouseEvent): string | undefined {
  for (const node of event.composedPath()) {
    const folder = origins.get(node);
    if (folder) return folder;
  }
}
