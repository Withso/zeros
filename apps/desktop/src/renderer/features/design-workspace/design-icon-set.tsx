import { useLayoutEffect, type ReactNode } from "react";

import { useInternalFeatureActive } from "../settings/internal-features";
import { NewDesignIconsContext } from "./design-icons";

/** Asks for the switch once: a list of layers draws hundreds of icons. */
export function DesignIconSet({ children }: { children: ReactNode }) {
  const active = useInternalFeatureActive("newDesignTab");
  // The marks inside a value field are masks in design-workspace-ui.css.
  useLayoutEffect(() => { document.documentElement.toggleAttribute("data-design-icons", active); }, [active]);
  return <NewDesignIconsContext.Provider value={active}>{children}</NewDesignIconsContext.Provider>;
}
