import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Tooltip } from "../../shared/ui/primitives";
import { cloudCredentialRemovalNeedsConfirmation, type CloudCredentialRemovalState } from "./cloud-credential-removal";

// Use the fenced server outcome to confirm running work, not a local or mirrored snapshot.
export function CloudCredentialRemovalDialog({ state, active, busy, onDecision }: {
  state?: CloudCredentialRemovalState;
  active: boolean;
  busy: boolean;
  onDecision(action: "confirm" | "cancel"): void;
}) {
  if (!active || !state || !cloudCredentialRemovalNeedsConfirmation(state)) return null;
  return <Dialog open onOpenChange={open => { if (!open && !busy) onDecision("cancel"); }}>
    <DialogContent className="max-w-sm" showCloseButton={!busy} onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onSubmitShortcut={() => onDecision("confirm")} submitDisabled={busy}>
      <DialogHeader>
        <DialogTitle>Remove this connection?</DialogTitle>
        <DialogDescription>All running agents will be stopped</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={() => { if (!busy) onDecision("cancel"); }}>No</Button>
        <Tooltip label="Remove connection" shortcut="⌘↩">
          <Button variant="destructive" disabled={busy} onClick={() => { if (!busy) onDecision("confirm"); }} aria-keyshortcuts="Meta+Enter Control+Enter">Yes, remove</Button>
        </Tooltip>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
