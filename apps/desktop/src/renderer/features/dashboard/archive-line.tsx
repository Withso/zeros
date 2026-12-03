import { cn } from "../../shared/ui/cn";

export function ArchiveLineText({ line, className }: { line: string; className: string }) {
  return (
    <span data-archive-line="" className={cn("block min-w-0 whitespace-normal", className)}>
      {line}
    </span>
  );
}
