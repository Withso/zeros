import { useEffect, useState, type ReactNode } from "react";
import { ListFilter, Search } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { CheckboxMark } from "../../shared/ui/primitives/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../shared/ui/primitives/input-group";

/** It doesn't clip, so its rows round their own fill at both ends. */
export const LIST_CARD = "border-border1 bg-bg1-raised divide-border1 flex min-w-0 flex-col divide-y rounded-xl border";

/** A row whose whole surface is the button inside it marked `data-row-open`. */
export const ROW_SURFACE =
  "relative cursor-pointer first:rounded-t-xl last:rounded-b-xl hover:bg-bg1-raised-hover has-[[data-state=open]]:bg-bg1-raised-hover has-[[data-row-open]:focus-visible]:inset-ring has-[[data-row-open]:focus-visible]:inset-ring-accent";

/** The button of a ROW_SURFACE: only its words show, and it takes every click that no other control of the row takes. */
export function RowOpenButton({ className, children, onClick }: { className?: string; children: ReactNode; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      data-row-open=""
      onClick={onClick}
      className={cn(
        "justify-start border-0 p-0 text-left after:absolute after:inset-0 hover:bg-transparent focus-visible:outline-none",
        className,
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
    </Button>
  );
}

export function ListLine({
  children,
  action,
  onAction,
  alert = false,
  className,
}: {
  children: ReactNode;
  action?: string;
  onAction?: () => void;
  alert?: boolean;
  className?: string;
}) {
  return (
    <div className={LIST_CARD}>
      <div
        className={cn(
          "text-fg2 flex min-h-14 items-center justify-center gap-2 px-3.5 text-xs leading-4.5",
          className,
        )}
      >
        <span role={alert ? "alert" : "status"} className="min-w-0 truncate">
          {children}
        </span>
        {action ? (
          <Button type="button" size="compact" onClick={onAction}>
            {action}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function SearchField({
  label,
  query,
  onQuery,
  className,
}: {
  label: string;
  query: string;
  onQuery: (query: string) => void;
  className: string;
}) {
  return (
    <InputGroup className={className}>
      <InputGroupAddon>
        <Search strokeWidth={1.5} aria-hidden="true" />
      </InputGroupAddon>
      <InputGroupInput
        data-automations-search=""
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !query) return;
          event.preventDefault();
          onQuery("");
        }}
        spellCheck={false}
        autoComplete="off"
      />
    </InputGroup>
  );
}

/** Clear and Try again are gone once pressed, so the keyboard goes to the search. */
export const focusSearch = (page: HTMLElement | null) =>
  page?.querySelector<HTMLInputElement>("[data-automations-search]")?.focus();

export interface FilterGroup {
  label: string;
  choices: readonly { value: string; label: string }[];
  chosen: readonly string[];
  onChange: (chosen: string[]) => void;
}

export function FilterMenu({ active, groups, onClear }: { active: boolean; groups: readonly FilterGroup[]; onClear: () => void }) {
  const [open, setOpen] = useState(false);
  // A portal is outside the page that turns inert when it's left.
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);
  const filtering = groups.some(({ chosen }) => chosen.length > 0);
  return (
    <DropdownMenu open={active && open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <IconButton label="Filter" size="standard" aria-pressed={filtering}>
          <ListFilter strokeWidth={1.5} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {groups.map(({ label, choices, chosen, onChange }) => (
          <DropdownMenuGroup key={label} aria-label={label}>
            <DropdownMenuLabel>{label}</DropdownMenuLabel>
            {choices.map((choice) => {
              const on = chosen.includes(choice.value);
              return (
                <DropdownMenuItem
                  key={choice.value}
                  role="menuitemcheckbox"
                  aria-checked={on}
                  onSelect={(event) => {
                    event.preventDefault();
                    onChange(on ? chosen.filter((value) => value !== choice.value) : [...chosen, choice.value]);
                  }}
                >
                  <CheckboxMark checked={on} />
                  <span className="min-w-0 flex-1 truncate">{choice.label}</span>
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
          </DropdownMenuGroup>
        ))}
        <DropdownMenuItem onSelect={onClear}>Clear</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
