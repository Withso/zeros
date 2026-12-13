// `webContents.capturePage` waits for the compositor's next frame, which may
// never come (a hung renderer, a GPU process that stops answering). Every
// Browser capture is bounded by the same deadline so no caller waits on one
// forever.

export const CAPTURE_PAGE_TIMEOUT_MS = 4_000;

/** Captures a page may have running in Chromium at once, those past their
 * deadline included. A capture holds its place from the moment it starts
 * until Chromium settles it, so neither retries after a timeout nor captures
 * started together can pile up behind a hung renderer. */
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

const runningByPage = new WeakMap<object, number>();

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
 * CAPTURE_ABANDONED_MAX of that page's captures are still running. */
export async function capturePageWithin<T>(
  page: object,
  capture: () => Promise<T>,
  timeoutMs: number = CAPTURE_PAGE_TIMEOUT_MS,
): Promise<T> {
  const running = runningByPage.get(page) ?? 0;
  if (running >= CAPTURE_ABANDONED_MAX) throw new CapturePageUnavailableError();
  runningByPage.set(page, running + 1);
  let pending: Promise<T>;
  try {
    pending = capture();
  } catch (error) {
    release(page);
    throw error;
  }
  const settle = () => release(page);
  pending.then(settle, settle);
  return captureWithin(pending, timeoutMs);
}

function release(page: object): void {
  const left = (runningByPage.get(page) ?? 1) - 1;
  if (left > 0) runningByPage.set(page, left);
  else runningByPage.delete(page);
}
