import type { AutomationSender } from "@zeros/protocol/automations";
import { AutomationsIcon } from "../../shared/ui/automations-icon";
import { useAutomationsOffered } from "../automations/automations-access";

/** Above a message that an automation sent, where a colleague's name would stand. */
export function AutomationSenderLine({ sender }: { sender: AutomationSender }) {
  if (!useAutomationsOffered()) return null;
  return (
    <div data-automation-sender="" className="text-fg2 mb-2 flex max-w-full min-w-0 items-center gap-1.5 self-end px-1 text-xs leading-4.5">
      <span className="sr-only">Sent by</span>
      <AutomationsIcon className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{sender.name}</span>
    </div>
  );
}
