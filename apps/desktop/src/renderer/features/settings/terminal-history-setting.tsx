import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/renderer/shared/ui/primitives/button";
import {
  Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/renderer/shared/ui/primitives/dialog";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";
import { useNativeRuntime } from "../../platform/runtime";
import { clearSavedTerminalHistory } from "../../shell/terminal/terminal-store";
import { retainedDialogOpen } from "./retained-surface";
import { SettingsRow } from "./settings-ui";

export function TerminalHistorySetting({ surfaceActive }: { surfaceActive: boolean }) {
  const { ready } = useNativeRuntime();
  const [open, setOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  if (!ready) return null;

  async function clear() {
    setClearing(true);
    try {
      await clearSavedTerminalHistory();
      setOpen(false);
      toast.success("Terminal history cleared.");
    } catch {
      toast.error("Could not clear terminal history.");
    } finally {
      setClearing(false);
    }
  }

  return (
    <Dialog open={retainedDialogOpen(surfaceActive, open)} onOpenChange={value => { if (!clearing) setOpen(value); }}>
      <SettingsRow label="Terminal history" hint="Saved output on this Mac.">
        <DialogTrigger asChild>
          <Button variant="secondary" aria-label="Clear terminal history">Clear</Button>
        </DialogTrigger>
      </SettingsRow>
      <DialogContent size="sm" showCloseButton={!clearing} onEscapeKeyDown={event => { if (clearing) event.preventDefault(); }} onSubmitShortcut={() => void clear()} submitDisabled={clearing}>
        <DialogHeader>
          <DialogTitle>Clear terminal history?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            Permanently delete saved terminal output from all workspaces on this Mac. Open tabs keep their current scrollback.
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" disabled={clearing}>Cancel</Button>
          </DialogClose>
          <Tooltip label="Clear history" shortcut="⌘↩">
            <Button variant="destructive" loading={clearing} onClick={() => void clear()} aria-keyshortcuts="Meta+Enter Control+Enter">Clear history</Button>
          </Tooltip>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
