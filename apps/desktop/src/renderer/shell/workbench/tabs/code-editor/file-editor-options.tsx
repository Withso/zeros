import { useEffect, useId, useState } from "react";
import { Ellipsis } from "lucide-react";
import {
  Button,
  Kbd,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Switch,
} from "@/renderer/shared/ui/primitives";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { cn } from "@/renderer/shared/ui/cn";
import {
  setFileEditorPreferences,
  useFileEditorPreferences,
  type EditorKeybindings,
} from "./editor-preferences";

const ROW = "text-fg1 flex min-h-7 items-center justify-between gap-4 rounded-lg px-2 py-1 text-xs leading-4.5";

function OptionSwitch({
  id,
  label,
  hint,
  checked,
  disabled = false,
  onCheckedChange,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label htmlFor={id} className={cn(ROW, !disabled && "cursor-pointer")}>
      <span className="flex min-w-0 flex-col">
        {label}
        {hint && <span className="text-fg3 text-3xxs leading-4">{hint}</span>}
      </span>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </label>
  );
}

export interface FileEditorControls {
  dirty: boolean;
  saving: boolean;
  canSave: boolean;
  canDiscard: boolean;
  save: () => void;
  discard: () => void;
  /** Conflict blocks still in the draft, for the header navigator. */
  conflicts: {
    count: number;
    /** 1-based block at or after the caret. */
    shown: number;
    previous: () => void;
    next: () => void;
  } | null;
}

export function FileEditorOptions({
  active,
  controls,
  canDiff,
  canBlame = canDiff,
  diffView,
  diffWaiting = false,
  onDiffViewChange,
}: {
  active: boolean;
  controls: FileEditorControls | null;
  canDiff: boolean;
  /** Git blame needs only the workspace; a file without a Diff view can still have it. */
  canBlame?: boolean;
  /** Whether this tab shows Diff view: the shared preference, or the tab's own
   *  request (opened from a Changes card). */
  diffView: boolean;
  /** Git still lists the file as conflicted, so Diff view waits. */
  diffWaiting?: boolean;
  onDiffViewChange: (diffView: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const preferences = useFileEditorPreferences();
  const id = useId();
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);
  // Diff view replaces the source editor, the only surface that blame
  // annotates and that has Vim keys.
  const diffShown = diffView && canDiff && !diffWaiting;
  const toggle = (field: "lineNumbers" | "wordWrap" | "autoSave", label: string) => (
    <OptionSwitch
      id={`${id}-${field}`}
      label={label}
      checked={preferences[field]}
      onCheckedChange={(value) => setFileEditorPreferences({ [field]: value })}
    />
  );
  return (
    <Popover open={active && open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton label="File options" size="dense" disabled={!active}>
          <Ellipsis />
        </IconButton>
      </PopoverTrigger>
      {/* The menu recipe: a 4px inset and 28px rows with 8px corners, the
          actions and the switches on one left edge. */}
      <PopoverContent
        align="end"
        className="w-60 p-1"
        aria-label="File options"
      >
        <Button
          variant="ghost"
          className="h-auto min-h-7 w-full justify-start rounded-lg px-2 font-normal"
          disabled={!controls?.canSave}
          onClick={() => {
            controls?.save();
            setOpen(false);
          }}
        >
          {controls?.saving ? "Saving…" : "Save file"}
          <Kbd className="ml-auto">⌘S</Kbd>
        </Button>
        <Button
          variant="ghost"
          className="h-auto min-h-7 w-full justify-start rounded-lg px-2 font-normal"
          disabled={!controls?.canDiscard}
          onClick={() => {
            controls?.discard();
            setOpen(false);
          }}
        >
          Discard changes
        </Button>
        <Separator className="-mx-1 my-1 w-auto" />
        <OptionSwitch
          id={`${id}-diff`}
          label="Diff view"
          hint={diffWaiting ? "Resolve conflicts first" : undefined}
          checked={diffView}
          disabled={!canDiff || diffWaiting}
          onCheckedChange={onDiffViewChange}
        />
        <Separator className="-mx-1 my-1 w-auto" />
        {toggle("lineNumbers", "Line numbers")}
        {toggle("wordWrap", "Word wrap")}
        {!diffShown && (
          <OptionSwitch
            id={`${id}-blame`}
            label="Git blame"
            checked={preferences.gitBlame && canBlame}
            disabled={!canBlame}
            onCheckedChange={(gitBlame) => setFileEditorPreferences({ gitBlame })}
          />
        )}
        {toggle("autoSave", "Auto save")}
        <Separator className="-mx-1 my-1 w-auto" />
        <div className={ROW}>
          <span className="flex min-w-0 flex-col">
            Keybindings
            {diffShown && (
              <span className="text-fg3 text-3xxs leading-4">
                Source view only
              </span>
            )}
          </span>
          <Select
            value={diffShown ? "default" : preferences.keybindings}
            disabled={diffShown}
            onValueChange={(keybindings: EditorKeybindings) =>
              setFileEditorPreferences({ keybindings })
            }
          >
            <SelectTrigger size="compact" aria-label="Keybindings">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="default">Default</SelectItem>
              <SelectItem value="vim">Vim</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </PopoverContent>
    </Popover>
  );
}
