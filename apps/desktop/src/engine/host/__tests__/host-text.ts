import { remoteTurnNoticeText } from "../../../../shared/remote-turn-notice";
import type { HostAgentEvent } from "../adapter";

/** The host's plain lines and closing notices, excluding the provider's own output. */
export function hostText(event: HostAgentEvent): string[] {
  if (event.kind === "text") return [event.text];
  if (event.kind !== "update") return [];
  const notice = remoteTurnNoticeText(event.turnId, event.update);
  return notice === null ? [] : [notice];
}
