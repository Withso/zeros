import { useState } from "react";
import { Download, SquareArrowOutUpRight } from "lucide-react";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import {
  canDownloadWorkspaceFile,
  canOpenWorkspaceFile,
  downloadWorkspaceFile,
  openWorkspaceFile,
} from "../file-download";

/** The way out of a file Zeros can't show: save it, or open it on this Mac. */
export function FileNoPreviewActions({ cwd, path }: { cwd?: string; path: string }) {
  const [downloading, setDownloading] = useState(false);
  const download = canDownloadWorkspaceFile(cwd) ? cwd : null;
  const open = canOpenWorkspaceFile(cwd) ? cwd : null;
  if (!download && !open) return null;
  return (
    <div className="flex items-center gap-2">
      {download && (
        <Button
          size="compact"
          loading={downloading}
          onClick={() => {
            setDownloading(true);
            void downloadWorkspaceFile(download, path)
              .catch((error: unknown) =>
                toast.error(error instanceof Error && /too large/.test(error.message)
                  ? error.message : "Couldn't download this file."))
              .finally(() => setDownloading(false));
          }}
        >
          <Download />
          Download
        </Button>
      )}
      {open && (
        <Button
          variant="ghost"
          size="compact"
          onClick={() => {
            void openWorkspaceFile(open, path).catch(() =>
              toast.error("Couldn't open this file in its default app."));
          }}
        >
          <SquareArrowOutUpRight />
          Open
        </Button>
      )}
    </div>
  );
}
