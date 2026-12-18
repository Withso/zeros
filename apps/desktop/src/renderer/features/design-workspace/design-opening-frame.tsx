import { LoaderCircle } from "lucide-react";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";

export function DesignOpeningFrame() {
  return (
    <div data-design-opening-frame="" role="status" aria-busy="true"
      className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden">
      <span className="sr-only">Loading Design…</span>
      <div aria-hidden="true" className="flex aspect-3/2 max-h-3/4 w-3/4 max-w-3xl flex-col gap-2">
        <LoaderCircle className="text-fg3 mb-1 size-4 shrink-0 animate-spin self-center motion-reduce:animate-none" />
        <SkeletonLine className="w-16" />
        <SkeletonLine className="min-h-0 flex-1 rounded-md" />
      </div>
    </div>
  );
}
