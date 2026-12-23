import { DEVICE_PAIRING_LIMITS } from "@zeros/protocol/device-commands";
import { Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { DevicePairingView } from "../../../../shared/device-pairing";
import { machineName } from "../../features/settings/machine-text";
import { cancelDevicePairing, confirmDevicePairing, issueDevicePairing, readDevicePairing } from "../../platform/paired-machines";
import { copyToClipboardWithFallback } from "../../shared/lib/clipboard";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";

const POLL_MS = 2_000;
const EXPIRED = "This code expired. Add the machine again.";
const REFUSED = "The pairing was cancelled on the other computer.";
const FAILED = "Couldn’t add this machine.";
const lost = () => ({ ok: false as const, retry: true });

/** Pairs a computer whose commands this workspace's agents may ask for. Closing it cancels the code. */
export function AddWorkspaceMachine({ workspaceId, chatId, onClose }: { workspaceId: string; chatId: string; onClose(): void }) {
  const [command, setCommand] = useState<string>();
  const [view, setView] = useState<DevicePairingView>();
  const [agreed, setAgreed] = useState(false);
  /** The code the person said matches. */
  const seen = useRef<string | null>(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });

  useEffect(() => {
    let live = true, pairingId: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (id: string) => void cancelDevicePairing(workspaceId, id).catch(() => {});
    const end = (words?: string) => {
      live = false;
      if (words) toast.error(words);
      close.current();
    };
    const step = async (id: string, until: number) => {
      let answer = await readDevicePairing(workspaceId, id).catch(lost);
      if (live && answer.ok && answer.value.state === "redeemed" && seen.current && !answer.value.appConfirmed)
        answer = await confirmDevicePairing(workspaceId, id, seen.current).catch(lost);
      if (!live) return;
      if (answer.ok) {
        const { state, machine } = answer.value;
        if (state === "confirmed") return end();
        if (state === "expired" || state === "cancelled") return end(state === "cancelled" && machine ? REFUSED : EXPIRED);
        setView(answer.value);
      } else if (!answer.retry) {
        cancel(id);
        return end(FAILED);
      }
      if (Date.now() > until) return end(EXPIRED);
      timer = setTimeout(() => void step(id, until), POLL_MS);
    };
    void issueDevicePairing(workspaceId, chatId).catch(lost).then(issued => {
      if (!issued.ok) { if (live) end(FAILED); return; }
      if (!live) return cancel(issued.value.pairingId);
      pairingId = issued.value.pairingId;
      setCommand(`zeros connect ${issued.value.code}`);
      void step(pairingId, Date.now() + DEVICE_PAIRING_LIMITS.ttlSeconds * 1000);
    });
    return () => {
      clearTimeout(timer);
      if (live && pairingId) cancel(pairingId);
      live = false;
    };
  }, [workspaceId, chatId]);

  const code = view?.comparisonCode, name = machineName(view?.machine?.name ?? "");
  const waiting = code ? agreed && <>Waiting for <bdi>{name}</bdi>…</> : "Waiting for the computer…";
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{code ? <>Does <bdi>{name}</bdi> show this code?</> : "Add machine"}</DialogTitle>
          <DialogDescription>{code ? "Agents here can then ask to run commands on it." : "Run this on the other computer."}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {code ? (
            <div className="bg-bg2 text-fg1 flex h-16 items-center justify-center rounded-lg font-mono text-lg font-medium">
              {code.slice(0, 3)}&nbsp;{code.slice(3)}
            </div>
          ) : (
            <div className="bg-bg2 flex min-h-8 items-center justify-between gap-2 rounded-md py-1 pr-1 pl-3" aria-busy={!command}>
              <code className="text-fg1 min-w-0 font-mono text-xs break-words select-text">{command}</code>
              <IconButton size="compact" label="Copy command" disabled={!command} onClick={() => void copyToClipboardWithFallback(command!)
                .then(ok => ok ? toast.success("Copied") : toast.error("Could not copy"))}><Copy /></IconButton>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          {waiting && <span role="status" className="text-fg3 mr-auto self-center text-xs">{waiting}</span>}
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          {code && !agreed && <Button variant="primary" onClick={() => { seen.current = code; setAgreed(true); }}>Codes match</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
