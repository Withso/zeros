import { createContext, useContext } from "react";
import { Check, ChevronDown, ChevronRight, ChevronUp, CircleAlert, Minus, Search, X, type LucideIcon, type LucideProps } from "lucide-react";

const LUCIDE = {
  check: Check,
  minus: Minus,
  "chevron-down": ChevronDown,
  "chevron-right": ChevronRight,
  "chevron-up": ChevronUp,
  search: Search,
  close: X,
  alert: CircleAlert,
};

export type ControlIcons = Readonly<Record<keyof typeof LUCIDE, LucideIcon>>;

/** A surface with an icon set of its own hands its drawings to the shared controls in it. */
export const ControlIconsContext = createContext<ControlIcons>(LUCIDE);

/** A mark that belongs to a shared control: its arrow, check, search or close glyph. */
export function ControlIcon({ name, ...props }: Omit<LucideProps, "ref" | "name"> & { name: keyof ControlIcons }) {
  const Icon = useContext(ControlIconsContext)[name];
  return <Icon {...props} />;
}
