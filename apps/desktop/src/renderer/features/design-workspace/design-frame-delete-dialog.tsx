import { useRef } from "react";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tooltip,
} from "../../shared/ui/primitives";

/** What deleting a main component frame leaves without a definition, as the
 * engine counted it. */
export interface DesignFrameComponentUsage {
  component: string;
  title: string;
  instances: number;
  frames: number;
}

const count = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;

const usedBy = ({ component, instances, frames }: DesignFrameComponentUsage) =>
  `${count(instances, "instance", "instances")} in ${count(frames, "frame", "frames")} ${instances === 1 ? "uses" : "use"} zd-${component}`;

/** Asks once before deleting main component frames other frames place: their
 * instances show nothing without them. Undo brings them back. */
export function DesignFrameDeleteDialog({
  usage,
  onCancel,
  onDelete,
}: {
  usage: readonly DesignFrameComponentUsage[] | null;
  onCancel: () => void;
  onDelete: () => void;
}) {
  // The dialog animates out after `usage` clears; keep naming the last one.
  const shown = useRef(usage);
  if (usage) shown.current = usage;
  const current = usage ?? shown.current;
  return (
    <Dialog
      open={usage !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        size="sm"
        onSubmitShortcut={() => {
          if (usage) onDelete();
        }}
      >
        <DialogHeader>
          <DialogTitle>{current && current.length > 1 ? `Delete ${current.length} components?` : `Delete component ${current?.[0]?.title ?? ""}?`}</DialogTitle>
          <DialogDescription>
            {current ? `${current.map(usedBy).join(", ")}; they show nothing without ${current.length > 1 ? "them" : "it"}.` : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Tooltip label="Delete" shortcut="⌘↩">
            <Button
              variant="destructive"
              onClick={() => {
                if (usage) onDelete();
              }}
              aria-keyshortcuts="Meta+Enter Control+Enter"
            >
              Delete
            </Button>
          </Tooltip>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
