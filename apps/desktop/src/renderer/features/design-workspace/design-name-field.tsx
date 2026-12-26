import type { RefObject } from "react";
import { Input } from "../../shared/ui/primitives";

/** A page or a folder gets its name where the name stands, in the header. */
export function DesignNameField({ label, draft, onDraft, pending, inputRef, onSubmit, onLeave, onCancel }: {
  label: string;
  draft: string;
  onDraft: (draft: string) => void;
  pending: boolean;
  inputRef: RefObject<HTMLInputElement>;
  /** Enter. */
  onSubmit: () => void;
  /** The focus goes somewhere else. */
  onLeave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex h-7 min-w-0 items-center">
      <Input
        ref={inputRef}
        autoFocus
        aria-label={label}
        className="h-7 w-48 min-w-0 text-xs"
        value={draft}
        // Not disabled: that would hand its keys to the canvas, and Backspace would delete a layer.
        readOnly={pending}
        maxLength={120}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => onDraft(event.target.value)}
        onBlur={onLeave}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.preventDefault();
          if (pending) return;
          if (event.key === "Enter") onSubmit();
          else onCancel();
        }}
      />
    </div>
  );
}
