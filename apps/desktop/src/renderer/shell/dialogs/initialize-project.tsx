import { useEffect, useState } from "react";

import { GIT_SETUP_MESSAGE } from "../folder-git";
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
  // Opt-in, unlike Start from scratch: this folder already has content, and
  // initializing should not chain into another dialog unless asked.
  const [publish, setPublish] = useState(false);
  useEffect(() => {
    if (folder !== null) setPublish(false);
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
            {GIT_SETUP_MESSAGE}
          </p>
          <label className="flex items-center justify-between gap-2">
            <span className="flex flex-col gap-0.5">
              <span className="text-fg1 text-sm font-medium">
                Publish to GitHub
              </span>
              <span className="text-fg2 text-xs">
                Create a private repo after setup.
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
