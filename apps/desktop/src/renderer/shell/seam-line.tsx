import { useEffect, useRef, useState } from "react";
import { cn } from "../shared/ui/cn";

/** Applied to a seam's separator so its line shows while it is hovered. */
export const SEAM_HANDLE_CLS = "group/seam";

/**
 * The resize line of a panel seam (Shell-Seam-Fade): 1px of --border4 that
 * shows while the seam is hovered or dragged and fades out over a quarter of
 * the seam at each end, so it never cuts into a rounded corner. Place it
 * inside the separator and position it with `className`.
 */
export function SeamLine({
  orientation,
  className,
}: {
  orientation: "vertical" | "horizontal";
  className?: string;
}) {
  return <SeamLineDrag orientation={orientation} className={className} />;
}

/** A quieter faded line at rest, for an edge that always needs one (the icon
 * rail beside the docked sidebar): --border1 at its brightest, so it
 * separates without competing with the hover and drag line. Not a resize
 * handle. */
export function RestingSeamLine({ shown, className }: { shown: boolean; className?: string }) {
  return (
    <div
      aria-hidden="true"
      data-seam-line="resting"
      data-shown={shown || undefined}
      className={cn(
        "bg-border1 seam-fade-y pointer-events-none absolute w-px opacity-0 transition-opacity duration-slow ease-move motion-reduce:transition-none data-[shown]:opacity-100",
        className,
      )}
    />
  );
}

function SeamLineDrag({
  orientation,
  className,
}: {
  orientation: "vertical" | "horizontal";
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    // A drag carries the pointer off the handle, so hover alone would drop the
    // line mid-drag; follow the press until it ends anywhere in the window.
    const handle = ref.current?.parentElement;
    if (!handle) return;
    let end: (() => void) | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      setDragging(true);
      end = () => {
        setDragging(false);
        window.removeEventListener("pointerup", end!, true);
        window.removeEventListener("pointercancel", end!, true);
        end = null;
      };
      window.addEventListener("pointerup", end, true);
      window.addEventListener("pointercancel", end, true);
    };
    handle.addEventListener("pointerdown", onPointerDown);
    return () => {
      handle.removeEventListener("pointerdown", onPointerDown);
      end?.();
    };
  }, []);
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-seam-line={orientation}
      data-dragging={dragging || undefined}
      className={cn(
        "bg-border4 pointer-events-none absolute opacity-0 transition-opacity duration-fast ease-standard motion-reduce:transition-none group-hover/seam:opacity-100 data-[dragging]:opacity-100",
        orientation === "vertical" ? "seam-fade-y w-px" : "seam-fade-x h-px",
        className,
      )}
    />
  );
}
