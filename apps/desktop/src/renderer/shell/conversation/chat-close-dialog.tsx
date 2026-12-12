import {
  Button,
  ButtonShortcut,
  Dialog,
  DialogContent,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives";

/** Destructive confirmation fixture used by the project-folder setup harness. */
export function ChatCloseDialog({
  copy,
  onCancel,
  onConfirm,
}: {
  copy: { title: string; description: string };
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="max-w-md" onSubmitShortcut={onConfirm}>
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button autoFocus variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm} aria-keyshortcuts="Meta+Enter Control+Enter">
            Close anyway
            <ButtonShortcut keys="⌘↵" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
