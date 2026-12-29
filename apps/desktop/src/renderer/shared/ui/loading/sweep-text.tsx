import { useRef, type ComponentProps } from "react";

import { useElementActivity } from "./activity-scope";

/** Words with a light sweeping through them; `className` names the sweep.
 * Out of sight, or while Zeros isn't in front, they rest in the plain grey
 * Reduce Motion gives them (`[data-resting]` beside each sweep). A sweep starts
 * with its light left of the words, so it leaves that grey without a jump. */
export function SweepText(props: Omit<ComponentProps<"span">, "ref">) {
  const ref = useRef<HTMLSpanElement>(null);
  const active = useElementActivity(ref);
  return <span {...props} ref={ref} data-resting={active ? undefined : ""} />;
}
