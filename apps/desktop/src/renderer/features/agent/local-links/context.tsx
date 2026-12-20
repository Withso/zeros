import { createContext, useContext } from "react";
import type { LocalLinkScheme } from "@zeros/protocol/local-orchestration";
import type { LocalLinkIndex } from "./model";

export interface LocalLinksContextValue {
  /** Local chat and workspace links become chips. */
  enabled: boolean;
  /** Organization workspace links and copied cloud pages become chips. */
  cloud?: boolean;
  scheme: LocalLinkScheme;
  index: LocalLinkIndex | null;
  navigate: (href: string) => void;
}

export const LocalLinksContext = createContext<LocalLinksContextValue>({
  enabled: false,
  cloud: false,
  scheme: "zeros",
  index: null,
  navigate: () => {},
});
export const useLocalLinks = () => useContext(LocalLinksContext);
