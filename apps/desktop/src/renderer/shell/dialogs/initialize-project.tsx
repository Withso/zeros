import { useEffect, useState } from "react";

import { Button } from "../../shared/ui";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { Switch } from "../../shared/ui/primitives/switch";

export function InitializeProjectDialog({
  folder,
  onClose,
  onConfirm,
}: {
  folder: string | null;
  onClose: () => void;
  onConfirm: (folder: string, options: { publish: boolean }) => void;
}) {
  // Same default as Start from scratch: a new repository usually wants a
  // remote, and the Publish dialog still asks before creating it.
  const [publish, setPublish] = useState(true);
  useEffect(() => {
    if (folder !== null) setPublish(true);
  }, [folder]);

  return (
    <Dialog open={folder !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Create a workspace?</DialogTitle>
          <DialogDescription className="break-all">{folder}</DialogDescription>
        </DialogHeader>
        <DialogBody className="gap-5">
          <p className="text-fg2 text-xs">
            Set up Git to create a workspace for this folder.
          </p>
          <label className="flex items-center justify-between gap-2">
            <span className="flex flex-col gap-0.5">
              <span className="text-fg1 text-sm font-medium">
                Publish to GitHub
              </span>
              <span className="text-fg2 text-xs">
                Create a private repo after setup. Turn off to keep it local.
              </span>
            </span>
            <Switch checked={publish} onCheckedChange={setPublish} />
          </label>
        </DialogBody>
        <DialogFooter>
          <Button
            variant="primary"
            onClick={() => folder && onConfirm(folder, { publish })}
          >
            Initialize git and create
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
