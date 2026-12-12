import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CAPTURE_ABANDONED_MAX,
  CAPTURE_PAGE_TIMEOUT_MS,
  CapturePageTimeoutError,
  CapturePageUnavailableError,
  capturePageWithin,
  captureWithin,
} from "../capture-page-timeout";

afterEach(() => {
  vi.useRealTimers();
});

describe("captureWithin", () => {
  it("returns a capture that answers in time and clears its timer", async () => {
    vi.useFakeTimers();
    const result = captureWithin(Promise.resolve("picture"));
    await expect(result).resolves.toBe("picture");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes a capture's own failure through", async () => {
    vi.useFakeTimers();
    await expect(captureWithin(Promise.reject(new Error("UnknownVizError")))).rejects.toThrow(
      "UnknownVizError",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects at the deadline, not before, and drops a late answer", async () => {
    vi.useFakeTimers();
    let answer!: (value: string) => void;
    let fail!: (error: Error) => void;
    const late = new Promise<string>((resolve, reject) => {
      answer = resolve;
      fail = reject;
    });
    const result = captureWithin(late);
    const outcome = result.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(CAPTURE_PAGE_TIMEOUT_MS - 1);
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { error } = (await outcome) as { error: unknown };
    expect(error).toBeInstanceOf(CapturePageTimeoutError);
    expect(vi.getTimerCount()).toBe(0);
    answer("too late");
    fail(new Error("also too late"));
    await vi.advanceTimersByTimeAsync(0);
    await expect(result).rejects.toBeInstanceOf(CapturePageTimeoutError);
  });

});

describe("capturePageWithin", () => {
  it("refuses to start a page's capture while its hung ones are at the cap", async () => {
    vi.useFakeTimers();
    const page = {};
    const releases: Array<(value: string) => void> = [];
    const capture = vi.fn(() => new Promise<string>((resolve) => { releases.push(resolve); }));
    for (let index = 0; index < CAPTURE_ABANDONED_MAX; index += 1) {
      const pending = capturePageWithin(page, capture).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(CAPTURE_PAGE_TIMEOUT_MS);
      expect(await pending).toBeInstanceOf(CapturePageTimeoutError);
    }
    await expect(capturePageWithin(page, capture)).rejects.toBeInstanceOf(
      CapturePageUnavailableError,
    );
    expect(capture).toHaveBeenCalledTimes(CAPTURE_ABANDONED_MAX);
    // A late failure settles a hung capture as much as a late picture does.
    releases.shift()!("late");
    await vi.advanceTimersByTimeAsync(0);
    await expect(capturePageWithin(page, async () => "next")).resolves.toBe("next");
    await expect(capturePageWithin({}, async () => "other page")).resolves.toBe("other page");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not count a capture that failed on its own", async () => {
    const page = {};
    for (let index = 0; index <= CAPTURE_ABANDONED_MAX; index += 1) {
      await expect(
        capturePageWithin(page, async () => { throw new Error("UnknownVizError"); }),
      ).rejects.toThrow("UnknownVizError");
    }
    await expect(capturePageWithin(page, async () => "ok")).resolves.toBe("ok");
  });
});
