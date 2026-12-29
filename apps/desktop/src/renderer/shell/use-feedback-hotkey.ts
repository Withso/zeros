import { isFeedbackConfigured } from "../features/feedback/submit-feedback";
import { useShortcut } from "../state/shortcuts";
import { leavesMacCursorKeys } from "./editable-target";

/** Command+Option+F opens the feedback dialog inside text fields too,
 * and feedback often follows a composer problem. */
export function useFeedbackHotkey(open: () => void): void {
  useShortcut("send-feedback", open, { when: (event, chosen) => isFeedbackConfigured() && leavesMacCursorKeys(event, chosen) });
}
