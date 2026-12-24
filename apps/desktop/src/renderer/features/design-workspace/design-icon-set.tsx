import { useLayoutEffect, type ReactNode } from "react";

import { ControlIconsContext, type ControlIcons } from "../../shared/ui/control-icons";
import { useInternalFeatureActive } from "../settings/internal-features";
import { Check, ChevronDown, ChevronRight, ChevronUp, CircleAlert, Minus, NewDesignIconsContext, Search, X } from "./design-icons";

const CONTROL_ICONS: ControlIcons = {
  check: Check, minus: Minus, "chevron-down": ChevronDown, "chevron-right": ChevronRight, "chevron-up": ChevronUp,
  search: Search, close: X, alert: CircleAlert,
};

/** Asks for the switch once: a list of layers draws hundreds of icons. */
export function DesignIconSet({ children }: { children: ReactNode }) {
  const active = useInternalFeatureActive("newDesignTab");
  // The marks inside a value field are masks in design-workspace-ui.css.
  useLayoutEffect(() => { document.documentElement.toggleAttribute("data-design-icons", active); }, [active]);
  return (
    <NewDesignIconsContext.Provider value={active}>
      <ControlIconsContext.Provider value={CONTROL_ICONS}>{children}</ControlIconsContext.Provider>
    </NewDesignIconsContext.Provider>
  );
}
