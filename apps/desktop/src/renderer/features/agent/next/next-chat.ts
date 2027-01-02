import { createContext, useContext } from "react";

/** Whether what is drawn here belongs to the new agent chat. The new sides say so once, so that a part used by both, such as one answer, needn't ask the switch itself. */
export const NextChat = createContext(false);
export const useNextChat = () => useContext(NextChat);
