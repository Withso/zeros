import { createContext } from "react";

// Closing the composer dock also closes menus whose triggers it hides.
export const ComposerConcealedContext = createContext(false);
