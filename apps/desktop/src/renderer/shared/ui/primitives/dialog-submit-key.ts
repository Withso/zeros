export interface SubmitKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  keyCode: number;
  nativeEvent: { isComposing?: boolean };
}

/** ⌘↩ (or Ctrl-Enter) submits; plain Enter keeps inserting a line. Never while
 *  an input method is composing, and never on key repeat. */
export function isDialogSubmitKey(event: SubmitKeyEvent): boolean {
  if (event.key !== "Enter" || event.altKey || event.shiftKey || event.repeat) return false;
  if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
  return event.metaKey || event.ctrlKey;
}
