import { Button } from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import type { ChangesImageSide, ChangesImages } from "./changes-image-diff";

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A changed image's card body: the old and new pictures side by side, or the
 * one that exists. Open shows the current file in Files, with zoom and pan. */
export function ChangesImageCompare({
  path,
  images,
  onOpen,
}: {
  path: string;
  images: ChangesImages;
  onOpen?: () => void;
}) {
  const both = !!images.before && !!images.after;
  const sides: Array<{ label: string; side: ChangesImageSide; open?: () => void }> = [];
  if (images.before) sides.push({ label: both ? "Before" : "Deleted", side: images.before });
  if (images.after) sides.push({ label: both ? "After" : "Added", side: images.after, open: onOpen });
  const name = path.split("/").pop() ?? path;
  return (
    <div data-testid="changes-image-diff" className={cn("bg-bg1 grid gap-3 p-3 font-sans", both && "grid-cols-2")}>
      {sides.map(({ label, side, open }) => (
        <figure key={label} className="m-0 flex min-w-0 flex-col gap-1.5">
          <figcaption className="text-fg3 flex h-6 items-center gap-2 text-xs">
            <span className="text-fg2">{label}</span>
            {"src" in side && <span className="tabular-nums">{size(side.bytes)}</span>}
            {open && "src" in side && (
              <Button variant="ghost" size="compact" className="ml-auto" onClick={open}>
                Open
              </Button>
            )}
          </figcaption>
          <div className="bg-bg2 flex min-h-24 flex-1 items-center justify-center rounded-md p-3">
            {"src" in side ? (
              <img
                src={side.src}
                alt={`${label}: ${name}`}
                draggable={false}
                className="max-h-80 max-w-full object-contain"
              />
            ) : (
              <p className="text-fg3 text-xs">{side.unavailable}</p>
            )}
          </div>
        </figure>
      ))}
    </div>
  );
}
