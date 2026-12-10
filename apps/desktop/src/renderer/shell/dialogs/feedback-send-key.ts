export interface SendKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  keyCode: number;
  nativeEvent: { isComposing?: boolean };
}

/** ⌘↩ (or Ctrl-Enter) sends; plain Enter keeps inserting a line. Never while
 *  an input method is composing. */
export function isFeedbackSendKey(event: SendKeyEvent): boolean {
  if (event.key !== "Enter" || event.altKey || event.shiftKey) return false;
  if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
  return event.metaKey || event.ctrlKey;
}
