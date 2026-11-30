export const textareaValue = (value: string) => value.replace(/\r\n?/g, "\n");

// Textarea offsets count CRLF as one character, but the saved value retains both.
export function secretOffset(value: string, offset: number): number {
  for (const match of value.matchAll(/\r\n/g)) {
    if (match.index >= offset) break;
    offset++;
  }
  return offset;
}

export function editMultilineValue(previous: string, next: string, caret: number): string {
  if (!previous.includes("\r")) return next;
  const shown = textareaValue(previous);
  let start = 0, end = shown.length, nextEnd = next.length;
  // Anchor the suffix at the caret to disambiguate adjacent LF and CRLF.
  while (end > 0 && nextEnd > caret && shown[end - 1] === next[nextEnd - 1]) { end--; nextEnd--; }
  while (start < end && start < nextEnd && shown[start] === next[start]) start++;
  return previous.slice(0, secretOffset(previous, start)) + next.slice(start, nextEnd) + previous.slice(secretOffset(previous, end));
}
