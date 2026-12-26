import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui";
import { Tooltip } from "../../shared/ui/primitives";
import { DropdownMenu, DropdownMenuContent, DropdownMenuEmpty, DropdownMenuSearch, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { CREATE_PICKER_SEARCH_MIN } from "./create-picker-search";

/** Create's project menu, the same for This Mac, Cloud and a person's other computers. The rows are the place's own. */
export function CreateProjectMenu({ label, name, icon, open, onOpenChange, disabled, onIntent, count, shown, query, onQuery, noun = "projects", footer, wide, children }: {
  /** What the button says. */
  label: string;
  /** The chosen one in full. */
  name?: string;
  icon?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  onIntent?: () => void;
  /** How many there are, and how many of them the search leaves. */
  count: number;
  shown: number;
  query: string;
  onQuery: (query: string) => void;
  noun?: "projects" | "repositories";
  footer?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  const searchable = count >= CREATE_PICKER_SEARCH_MIN;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <Tooltip label={name} disabled={open}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            aria-label="Choose project"
            disabled={disabled}
            onPointerEnter={onIntent}
            onFocus={onIntent}
            className="text-fg2 h-7 min-w-0 gap-1.5 px-2 text-sm font-normal hover:bg-transparent"
          >
            {icon}
            <span className="max-w-[180px] truncate">{label}</span>
            <ChevronDown size={12} className="text-fg2 opacity-70" />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        sideOffset={4}
        className={cn(wide ? "min-w-[240px]" : "min-w-[220px]")}
        header={searchable ? <DropdownMenuSearch value={query} onValueChange={onQuery} placeholder={`Search ${noun}`} aria-label={`Search ${noun}`} /> : undefined}
        footer={footer}
      >
        {children}
        {searchable && shown === 0 && <DropdownMenuEmpty>{`No ${noun} match`}</DropdownMenuEmpty>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
