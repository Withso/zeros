import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { isRemoteDestinationValue, parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "./bridge/remote-host-bridge";
import { openPage } from "../shell/workbench/open-page";
import { pagesOfAnotherComputer, previewUnavailable } from "./cloud-workspace-access";
import { isLoopbackUrl } from "../../../shared/loopback-url";
import { toast } from "../shared/ui/primitives/elements/toast";

let noticeId: string | number | undefined;

/** True: it was dealt with here, in that workspace's Browser or with the reason why not. It never leads to this Mac's own port. */
export function handleWorkspaceLoopback(folder: string | null | undefined, url: string): boolean {
  if (!folder || !isLoopbackUrl(url) || !normalizeExternalHttpUrl(url)) return false;
  if (pagesOfAnotherComputer(folder)) return openPage(folder, { url });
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
    // The host service that runs on this very Mac.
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
