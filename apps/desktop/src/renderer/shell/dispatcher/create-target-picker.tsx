// Create's "Merge into": the branch the new workspace targets. Metadata only
// until Create is pressed; null keeps the default (or a pull request's base).
import { useEffect, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Button } from "../../shared/ui";
import { Tooltip } from "../../shared/ui/primitives";
import { Popover, PopoverContent, PopoverTrigger } from "../../shared/ui/primitives/popover";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "../../shared/ui/primitives/command";

export function CreateTargetPicker({ branches, fallback, value, onChange, loading, active, disabled, onIntent }: {
  /** Remote branch names to offer. */
  branches: readonly string[];
  /** What the workspace targets with no choice: the default, or a picked pull request's base. */
  fallback: string | null;
  value: string | null;
  onChange(branch: string | null): void;
  loading: boolean;
  active: boolean;
  disabled: boolean;
  onIntent?(): void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active || disabled) setOpen(false);
  }, [active, disabled]);
  const current = value ?? fallback;
  const rows = current && !branches.includes(current) ? [current, ...branches] : branches;
  const label = current ? `Merge into ${current}` : "Merge into";
  return (
    <Popover open={active && !disabled && open} onOpenChange={next => { if (next) onIntent?.(); setOpen(next); }}>
      <Tooltip label={label} disabled={open}>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" disabled={disabled} aria-label={label} data-create-target-trigger=""
            onPointerEnter={onIntent} onFocus={onIntent}
            className="text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent">
            <span className="text-fg3 shrink-0">Merge into</span>
            <span className="max-w-[140px] truncate">{current ?? "default"}</span>
            <ChevronDown className="text-fg2 size-3 shrink-0" />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent align="start" sideOffset={4} className="w-[280px] p-0" aria-label="Merge into">
        <Command defaultValue={current ?? undefined}>
          <CommandInput placeholder="Search branches…" />
          <CommandList className="max-h-[260px]" aria-busy={loading || undefined}>
            {!loading && rows.length === 0 && <CommandEmpty>No remote branches found.</CommandEmpty>}
            {rows.map(branch => (
              <CommandItem key={branch} value={branch} onSelect={() => {
                onChange(branch === fallback ? null : branch);
                setOpen(false);
              }}>
                {branch === current ? <Check className="text-fg1 size-3.5 shrink-0" aria-label="Selected" /> : <span className="size-3.5 shrink-0" />}
                <span className="truncate">{branch}</span>
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
