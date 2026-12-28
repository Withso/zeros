import { Copy } from "lucide-react";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";

/** A short literal (a command or a one-time code) with an optional copy action. */
export function CopyableCode({ value, label }: { value: string; label?: string }) {
  return (
    <div className="border-border1 flex min-h-8 items-center justify-between gap-2 rounded-md border px-3 py-0.5">
      <code className={label ? "text-fg1 min-w-0 break-words font-code text-xs" : "text-fg1 min-w-0 break-words font-mono text-xs"}>{value}</code>
      {label && (
        <IconButton
          size="compact"
          label={label}
          onClick={() =>
            void navigator.clipboard.writeText(value)
              .then(() => toast.success("Copied"))
              .catch(() => toast.error("Could not copy"))
          }
        >
          <Copy />
        </IconButton>
      )}
    </div>
  );
}
