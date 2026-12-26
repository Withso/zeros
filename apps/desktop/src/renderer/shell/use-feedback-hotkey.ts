import { useEffect } from "react";

import { isFeedbackConfigured } from "../features/feedback/submit-feedback";
import { handleShortcut } from "../state/shortcuts";
import { isMacCursorKey } from "./editable-target";

/** Opens the feedback dialog, inside text fields too: the key types nothing,
 * and feedback often follows a composer problem. `open` is stable. */
export function useFeedbackHotkey(open: () => void): void {
  useEffect(() => {
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      if (isFeedbackConfigured() && !isMacCursorKey(event)) handleShortcut(event, "send-feedback", open, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [open]);
}
