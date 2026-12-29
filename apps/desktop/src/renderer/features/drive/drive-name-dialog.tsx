import type { DriveUpload } from "../../platform/drive";
import { Button } from "../../shared/ui/primitives/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { driveFileName } from "./drive-model";

/** Asked once for every added file whose name the Drive already has. */
export function DriveNameDialog({
  files,
  onClose,
  onChoose,
}: {
  files: DriveUpload[];
  onClose: () => void;
  onChoose: (choice: "replace" | "both") => void;
}) {
  if (!files.length) return null;
  const one = files.length === 1;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="sm" onSubmitShortcut={() => onChoose("replace")}>
        <DialogHeader>
          <DialogTitle>{one ? "Replace this file?" : `Replace ${files.length} files?`}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {one ? `${driveFileName(files[0]!.path)} is already in the Drive.` : "They are already in the Drive."}{" "}
            Replacing keeps the old {one ? "one in its" : "ones in their"} history.
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onChoose("both")}>
            Keep both
          </Button>
          <Button variant="primary" autoFocus onClick={() => onChoose("replace")}>
            Replace
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
