import { useCallback, useEffect, useState } from "react";

import { useShortcut } from "../../state/shortcuts";
import { onTextSearchRequest } from "../palette-requests";
import { selectedWords } from "./selected-words";

export interface FileSearchRequest {
  /** Changes each time it is asked for, also while it is open: then its words are selected again. */
  nonce: number;
  /** The words to look for, in place of the last search. */
  words?: string;
}

/** Opens the search on its key, and where another part of the window asks for it. */
export function useFileSearchRequest(isOpen: boolean, onOpen: () => void): FileSearchRequest {
  const [request, setRequest] = useState<FileSearchRequest>({ nonce: 0 });
  const ask = useCallback((words?: string) => {
    setRequest(({ nonce }) => ({ nonce: nonce + 1, words }));
    onOpen();
  }, [onOpen]);
  useShortcut("search-text", () => ask(isOpen ? undefined : selectedWords()), { capture: true, once: true });
  useEffect(() => onTextSearchRequest(ask), [ask]);
  return request;
}
