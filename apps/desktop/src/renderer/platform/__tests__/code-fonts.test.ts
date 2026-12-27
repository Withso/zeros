import { expect, it, vi } from "vitest";
import { readCodeFonts } from "../code-fonts";
import { nativeInvoke } from "../runtime";

vi.mock("../runtime", () => ({ nativeInvoke: vi.fn() }));

it("shares a slow request, times it out and discovers newly installed fonts on reopening", async () => {
  vi.useFakeTimers();
  try {
    const invoke = vi.mocked(nativeInvoke);
    invoke.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(["Menlo"])
      .mockResolvedValueOnce(["Menlo", "Monaco"]);
    const first = readCodeFonts(null);
    expect(readCodeFonts(null)).toBe(first);
    const failed = expect(first).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(await readCodeFonts(null)).toEqual(["Menlo"]);
    expect(await readCodeFonts(null)).toEqual(["Menlo", "Monaco"]);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
