import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/renderer/shared/ui/primitives/button";
import {
  Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/renderer/shared/ui/primitives/dialog";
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
      <SettingsRow label="Saved terminal history" hint="Clears saved terminal history on this Mac.">
        <DialogTrigger asChild>
          <Button variant="secondary">Clear terminal history</Button>
        </DialogTrigger>
      </SettingsRow>
      <DialogContent size="sm" showCloseButton={!clearing} onEscapeKeyDown={event => { if (clearing) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>Clear terminal history?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            Permanently delete saved terminal output from all workspaces on this Mac. Open tabs keep their current
            scrollback until they close. New tabs can save history again.
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" disabled={clearing}>Cancel</Button>
          </DialogClose>
          <Button variant="destructive" loading={clearing} onClick={() => void clear()}>Clear history</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
