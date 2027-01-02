import { useMemo, type ComponentType } from "react";
import { useInternalFeatureActive } from "../settings/internal-features";

/**
 * A part of the chat with today's side and the new one. The new one shows only
 * for staff who turned on "New agent chat" in Settings, Internal. Both get the
 * same values, and the switch can change while the chat is open: what a person
 * would miss lives above the sides, never in one of them.
 */
export function twoSides<Props extends object>(Today: ComponentType<Props>, Next: ComponentType<Props>) {
  return function TwoSides(props: Props) {
    const Side = useInternalFeatureActive("agentChat") ? Next : Today;
    // News about the account that doesn't change the answer draws nothing again.
    return useMemo(() => <Side {...props} />, [Side, props]);
  };
}
