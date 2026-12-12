import { useState } from "react";

import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";

export type BrowserClearDataKind = "cookies" | "cache";

/** What each clear does, said before it runs. Both clear the one session
 * that every Browser tab and preview window share, not just this tab; agent
 * browsers have their own sessions and keep theirs. */
export const BROWSER_CLEAR_DATA_COPY: Record<
  BrowserClearDataKind,
  { title: string; description: string; confirm: string; done: string; failed: string }
> = {
  cookies: {
    title: "Clear cookies for every Browser tab?",
    description:
      "Sites in every Browser tab and preview window sign you out, not just this page. Agent browsers keep their cookies.",
    confirm: "Clear cookies",
    done: "Cookies cleared",
    failed: "Couldn’t clear cookies",
  },
  cache: {
    title: "Clear the cache for every Browser tab?",
    description:
      "Pages in every Browser tab and preview window load fresh copies next time. You stay signed in. Agent browsers keep their cache.",
    confirm: "Clear cache",
    done: "Cache cleared",
    failed: "Couldn’t clear the cache",
  },
};

/** Asks before clearing the shared Browser session's cookies or cache. */
export function BrowserClearDataDialog({
  kind,
  onOpenChange,
  clear,
}: {
  /** The clear to confirm; null keeps the dialog closed. */
  kind: BrowserClearDataKind | null;
  onOpenChange: (open: boolean) => void;
  clear: (kind: BrowserClearDataKind) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  // Keep the last copy while the dialog animates closed.
  const [shown, setShown] = useState<BrowserClearDataKind>(kind ?? "cookies");
  if (kind && kind !== shown) setShown(kind);
  const copy = BROWSER_CLEAR_DATA_COPY[kind ?? shown];
  const run = async () => {
    const target = kind;
    if (!target) return;
    setPending(true);
    try {
      await clear(target);
      toast.success(BROWSER_CLEAR_DATA_COPY[target].done);
      onOpenChange(false);
    } catch (error) {
      toast.error(BROWSER_CLEAR_DATA_COPY[target].failed, {
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog
      open={kind !== null}
      onOpenChange={(open) => {
        if (!open && pending) return;
        onOpenChange(open);
      }}
    >
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button
            variant="secondary"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={pending}
            onClick={() => void run()}
          >
            {copy.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
