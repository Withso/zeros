import { useContext, type ComponentPropsWithoutRef } from "react";

import { cn } from "../../shared/ui/cn";
import { ComponentVariant, Diamond, MainComponent, NewDesignIconsContext } from "./design-icons";

export type DesignComponentSignKind = "main" | "variant" | "instance";

const SIGNS = {
  main: { Icon: MainComponent, name: "Main component", className: "fill-current" },
  variant: { Icon: ComponentVariant, name: "Variant", className: "fill-current" },
  instance: { Icon: Diamond, name: "Instance", className: undefined },
} as const;

/** Which part of a component something is: its main, the main while it shows
 * a variant, or an instance. Today's tab draws a variant as a main. */
export function DesignComponentSign({ kind, className, ...props }: Omit<ComponentPropsWithoutRef<"svg">, "ref"> & {
  kind: DesignComponentSignKind;
}) {
  const { Icon, name, className: fill } = SIGNS[kind];
  const named = useContext(NewDesignIconsContext) ? { role: "img", "aria-label": name } : { "aria-hidden": true } as const;
  return <Icon {...named} {...props} className={cn("text-violet-text shrink-0", fill, className)} />;
}
