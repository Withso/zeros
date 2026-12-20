import { useEffect, useState, type RefObject } from "react";
import { startElapsedDisplay } from "@/renderer/shared/ui/loading/elapsed-display";
import { CLOUD_COMPUTER_WAIT_MS, cloudComputerWaitDue } from "./cloud-prompt-presentation";

/** Whether a cloud message unbegun since `sentAt` has waited CLOUD_COMPUTER_WAIT_MS. The clock is the shared elapsed
 * display: it runs only while `host` is visible in a foreground window and recomputes from `sentAt` on reveal. It stops
 * once due. A new `sentAt` (another message) answers from its own send time at once. */
export function useCloudComputerWait(sentAt: number | undefined, host: RefObject<Element | null>): boolean {
  const [seen, setSeen] = useState<{ sentAt: number; due: boolean } | null>(null);
  const due = sentAt !== undefined && (seen?.sentAt === sentAt ? seen.due : cloudComputerWaitDue(sentAt, Date.now()));
  useEffect(() => {
    if (sentAt === undefined || due || !host.current) return;
    return startElapsedDisplay({ host: host.current, startedAt: sentAt, precision: () => CLOUD_COMPUTER_WAIT_MS,
      format: elapsed => elapsed >= CLOUD_COMPUTER_WAIT_MS, changed: value => setSeen({ sentAt, due: value }) });
  }, [sentAt, due, host]);
  return due;
}
