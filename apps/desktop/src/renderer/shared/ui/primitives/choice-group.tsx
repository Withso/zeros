// ChoiceGroup: pick one of a few things shown as pictures or colours: picture
// tiles (Appearance's mode and theme tiles), colour swatches and a small chip
// (an accent's Auto). Radix RadioGroup underneath, so the group is one tab
// stop and arrow keys move the choice, like RadioGroup's list.
//
// Selected is a 2px accent ring one pixel clear of the picture (a swatch uses
// fg1, since the swatch IS the colour); keyboard focus is the 1px accent
// outline further out, so it still shows on the selected item.

import * as React from "react";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";

import { cn } from "@/renderer/shared/ui/cn";

const FOCUS =
  "group-focus-visible:outline-accent group-focus-visible:outline-1 group-focus-visible:outline-offset-4";

function ChoiceGroup({ className, ...props }: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return <RadioGroupPrimitive.Root data-slot="choice-group" className={cn("flex", className)} {...props} />;
}

/** A picture with its name under it. `children` is the picture; it fills a
 *  box whose size the caller sets with `previewClassName`. */
function ChoiceTile({
  label,
  tag,
  children,
  className,
  previewClassName,
  ...props
}: Omit<React.ComponentProps<typeof RadioGroupPrimitive.Item>, "children"> & {
  label: React.ReactNode;
  /** Quiet text after the name, e.g. "Default". */
  tag?: React.ReactNode;
  children: React.ReactNode;
  previewClassName?: string;
}) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="choice-tile"
      className={cn(
        "group text-fg2 data-[state=checked]:text-fg1 flex min-w-0 cursor-pointer flex-col gap-1.5 text-left text-xs leading-4.5 focus-visible:outline-none",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <span
        className={cn(
          "ring-border1 group-hover:ring-border3 relative block overflow-hidden rounded-lg ring-1 transition-shadow duration-fast ease-out",
          "group-data-[state=checked]:ring-accent group-data-[state=checked]:ring-offset-bg1-raised group-data-[state=checked]:ring-2 group-data-[state=checked]:ring-offset-1",
          FOCUS,
          previewClassName,
        )}
      >
        {children}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 px-0.5">
        <span className="truncate">{label}</span>
        {tag && <span className="text-fg3 text-3xxs ml-auto leading-4">{tag}</span>}
      </span>
    </RadioGroupPrimitive.Item>
  );
}

/** A colour to pick, named for assistive tech by `label`. */
function ChoiceSwatch({
  color,
  label,
  className,
  ...props
}: Omit<React.ComponentProps<typeof RadioGroupPrimitive.Item>, "children" | "color"> & {
  color: string;
  label: string;
}) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="choice-swatch"
      aria-label={label}
      className={cn("group flex size-5 cursor-pointer items-center justify-center focus-visible:outline-none", className)}
      {...props}
    >
      <span
        className={cn(
          "inset-ring-border2 size-4 rounded-full inset-ring transition-shadow duration-fast ease-out",
          "group-data-[state=checked]:ring-fg1 group-data-[state=checked]:ring-offset-bg1-raised group-data-[state=checked]:ring-2 group-data-[state=checked]:ring-offset-2",
          "group-focus-visible:outline-accent group-focus-visible:outline-1 group-focus-visible:outline-offset-3",
        )}
        style={{ background: color }}
      />
    </RadioGroupPrimitive.Item>
  );
}

/** A small text choice that sits with swatches, e.g. "Auto", with an optional
 *  colour dot. */
function ChoiceChip({
  dot,
  children,
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Item> & { dot?: string }) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="choice-chip"
      className={cn(
        "border-border2 text-fg2 hover:border-border3 data-[state=checked]:border-fg1 data-[state=checked]:text-fg1 focus-visible:border-accent inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border pr-2 pl-1.5 text-xs leading-4.5 transition-colors duration-fast ease-out focus-visible:outline-none",
        !dot && "pl-2",
        className,
      )}
      {...props}
    >
      {dot && <span aria-hidden className="size-3 rounded-full" style={{ background: dot }} />}
      {children}
    </RadioGroupPrimitive.Item>
  );
}

export { ChoiceGroup, ChoiceTile, ChoiceSwatch, ChoiceChip };
