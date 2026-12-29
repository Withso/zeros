import { expect, it, vi } from "vitest";
import { readCodeFonts } from "../code-fonts";
import { nativeInvoke } from "../runtime";

vi.mock("../runtime", () => ({ nativeInvoke: vi.fn() }));

it("reads again on each open even while an earlier lookup is still pending", async () => {
  vi.useFakeTimers();
  try {
    const invoke = vi.mocked(nativeInvoke);
    invoke.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(["Menlo"])
      .mockResolvedValueOnce(["Menlo", "Monaco"]);
    const first = readCodeFonts(null);
    const reopened = readCodeFonts(null);
    expect(reopened).not.toBe(first);
    expect(await reopened).toEqual(["Menlo"]);
    const failed = vi.fn();
    void first.catch(failed);
    await vi.advanceTimersByTimeAsync(15_999);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error("Font discovery timed out"));
    expect(await readCodeFonts(null)).toEqual(["Menlo", "Monaco"]);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
