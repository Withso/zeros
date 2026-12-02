import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollAtCadence } from "../element-activity";

const listeners = new Map<string, () => void>();
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_300);
  listeners.clear();
  const target = { addEventListener: (type: string, fn: () => void) => listeners.set(type, fn), removeEventListener: (type: string) => listeners.delete(type) };
  vi.stubGlobal("document", { ...target, visibilityState: "visible", hasFocus: () => true });
  vi.stubGlobal("window", target);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("pollAtCadence", () => {
  it("fires on wall-clock multiples of the interval, so two surfaces share one moment", () => {
    const a = vi.fn(), b = vi.fn();
    const stopA = pollAtCadence(a, () => 5_000);
    vi.advanceTimersByTime(1_200);
    const stopB = pollAtCadence(b, () => 5_000);
    vi.advanceTimersByTime(3_499);
    expect(a).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(a).toHaveBeenCalledOnce(); expect(b).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(5_000);
    expect(a).toHaveBeenCalledTimes(2); expect(b).toHaveBeenCalledTimes(2);
    stopA(); stopB();
    vi.advanceTimersByTime(20_000);
    expect(a).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(0);
  });

  it("chooses the interval before each wait, and waits for a foreground change on null", () => {
    let ms: number | null = 1_000;
    const poll = vi.fn();
    const stop = pollAtCadence(poll, () => ms);
    vi.advanceTimersByTime(700);
    expect(poll).toHaveBeenCalledOnce();
    // The wait already chosen completes; the next choice is null, so polling pauses.
    ms = null;
    vi.advanceTimersByTime(10_000);
    expect(poll).toHaveBeenCalledTimes(2);
    ms = 5_000;
    listeners.get("focus")!();
    vi.advanceTimersByTime(5_000);
    expect(poll).toHaveBeenCalledTimes(3);
    stop();
  });
});
