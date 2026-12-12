// `webContents.capturePage` waits for the compositor's next frame, which may
// never come (a hung renderer, a GPU process that stops answering). Every
// Browser capture is bounded by the same deadline so no caller waits on one
// forever.

export const CAPTURE_PAGE_TIMEOUT_MS = 4_000;

/** Captures that passed their deadline but may still be running in Chromium,
 * per page. Past this many, that page starts no new capture until one of them
 * settles, so retries after a timeout cannot pile up behind a hung renderer. */
export const CAPTURE_ABANDONED_MAX = 2;

export class CapturePageTimeoutError extends Error {
  constructor() {
    super("capture timed out");
    this.name = "CapturePageTimeoutError";
  }
}

export class CapturePageUnavailableError extends Error {
  constructor() {
    super("capture unavailable");
    this.name = "CapturePageUnavailableError";
  }
}

const abandonedByPage = new WeakMap<object, number>();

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

/** `capture()` on `page` within the deadline, or a
 * `CapturePageUnavailableError` without starting one while
 * CAPTURE_ABANDONED_MAX of that page's captures are still out. */
export async function capturePageWithin<T>(
  page: object,
  capture: () => Promise<T>,
  timeoutMs: number = CAPTURE_PAGE_TIMEOUT_MS,
): Promise<T> {
  if ((abandonedByPage.get(page) ?? 0) >= CAPTURE_ABANDONED_MAX) {
    throw new CapturePageUnavailableError();
  }
  const pending = capture();
  try {
    return await captureWithin(pending, timeoutMs);
  } catch (error) {
    if (error instanceof CapturePageTimeoutError) {
      abandonedByPage.set(page, (abandonedByPage.get(page) ?? 0) + 1);
      const settle = () => {
        const left = (abandonedByPage.get(page) ?? 1) - 1;
        if (left > 0) abandonedByPage.set(page, left);
        else abandonedByPage.delete(page);
      };
      pending.then(settle, settle);
    }
    throw error;
  }
}
