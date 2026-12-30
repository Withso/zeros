import { useLayoutEffect, type ReactNode } from "react";

import { ControlIconsContext, type ControlIcons } from "../../shared/ui/control-icons";
import { Check, ChevronDown, ChevronRight, ChevronUp, CircleAlert, Minus, NewDesignIconsContext, Search, X } from "./design-icons";

const CONTROL_ICONS: ControlIcons = {
  check: Check, minus: Minus, "chevron-down": ChevronDown, "chevron-right": ChevronRight, "chevron-up": ChevronUp,
  search: Search, close: X, alert: CircleAlert,
};

export function DesignIconSet({ children }: { children: ReactNode }) {
  useLayoutEffect(() => { document.documentElement.toggleAttribute("data-design-icons", true); }, []);
  return (
    <NewDesignIconsContext.Provider value={true}>
      <ControlIconsContext.Provider value={CONTROL_ICONS}>{children}</ControlIconsContext.Provider>
    </NewDesignIconsContext.Provider>
  );
}
