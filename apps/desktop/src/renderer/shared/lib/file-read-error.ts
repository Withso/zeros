/** The one read error that runtimes of every version send, and callers compare, word for word. */
const MISSING = "file no longer exists on disk";

/** A file read's error as people see it. */
export const fileReadErrorText = (error: string | undefined): string | undefined =>
  error === MISSING ? "This file no longer exists on disk." : error;
