import { SunMoon } from "lucide-react";
import {
  normalizeBrowserAppearance,
  type BrowserAppearance,
} from "@zeros/protocol/browser-tools";

import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/renderer/shared/ui/primitives";

const BROWSER_APPEARANCE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

/** "Appearance" submenu shared by both Browser tab "..." menus. System is the
 * absence of a stored value: the page follows the Zeros appearance. */
export function BrowserAppearanceMenu({
  appearance,
  onAppearanceChange,
}: {
  appearance: BrowserAppearance | undefined;
  onAppearanceChange: (appearance: BrowserAppearance | undefined) => void;
}) {
  const current = appearance ?? "system";
  // One thing on the right of a row: here the chevron. The submenu checks
  // the current choice.
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <SunMoon aria-hidden="true" />
        <span className="flex-1">Appearance</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-[140px]">
        <DropdownMenuRadioGroup
          value={current}
          onValueChange={(value) => {
            const next = normalizeBrowserAppearance(value);
            if (next !== appearance) onAppearanceChange(next);
          }}
        >
          {BROWSER_APPEARANCE_OPTIONS.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
            >
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
