import type { FileMediaLease } from "@/renderer/platform/file-media";
import { formatBytes } from "@/renderer/features/settings/local-storage-format";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { ProgressBar } from "@/renderer/shared/ui/primitives/progress-bar";

const SHOW_AFTER_MS = 1000;

export async function downloadWithProgress(lease: FileMediaLease, name: string, total: number) {
  const controller = new AbortController();
  const id = crypto.randomUUID();
  const title = `Downloading ${name}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let received = 0, shownPercent = -1, hidden = false;
  const hide = () => {
    if (!hidden && shownPercent >= 0) toast.dismiss(id);
    hidden = true;
  };
  const show = () => {
    const percent = Math.floor(received * 100 / total);
    if (hidden || percent === shownPercent) return;
    shownPercent = percent;
    toast(title, {
      id,
      duration: Infinity,
      description: (
        <>
          <span className="tabular-nums">{formatBytes(received)} of {formatBytes(total)}</span>
          <ProgressBar value={percent} aria-label={title} className="mt-2" />
        </>
      ),
      actions: (
        <Button variant="secondary" onClick={() => {
          hide();
          controller.abort();
        }}>Cancel</Button>
      ),
      onDismiss: () => { hidden = true; },
    });
  };
  try {
    return await lease.download(name, {
      signal: controller.signal,
      onProgress(bytes) {
        received = bytes;
        // The first range is the first indication that the save dialog was accepted.
        if (timer === undefined) timer = setTimeout(show, SHOW_AFTER_MS);
        else if (shownPercent >= 0) show();
      },
    });
  } finally {
    clearTimeout(timer);
    hide();
  }
}
