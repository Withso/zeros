// `webContents.capturePage` waits for the compositor's next frame, which may
// never come (a hung renderer, a GPU process that stops answering). Every
// Browser capture is bounded by the same deadline so no caller waits on one
// forever.

export const CAPTURE_PAGE_TIMEOUT_MS = 4_000;

export class CapturePageTimeoutError extends Error {
  constructor() {
    super("capture timed out");
    this.name = "CapturePageTimeoutError";
  }
}

/** `capture`, or a `CapturePageTimeoutError` once `timeoutMs` has passed.
 * A result that arrives after the deadline is dropped. */
export async function captureWithin<T>(
  capture: Promise<T>,
  timeoutMs: number = CAPTURE_PAGE_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      capture,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new CapturePageTimeoutError()), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
